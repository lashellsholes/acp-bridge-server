import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  InitializeResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { HttpAcpClient, tryAutoApprovePermission } from '../acp-client';
import { getSavedToken } from '../api';
import { classifyConfigOption } from '../config-option-display';
import {
  AppSettings,
  ChatTurnItem,
  ConfigOptionItem,
  DiagEvent,
  PendingPermission,
  PublicProvider,
  SessionSummary,
  ToolCallItem,
} from '../types';
import {
  extractConfigOptions,
  loadCachedConfigOptions,
  loadLocalHistory,
  saveCachedConfigOptions,
  saveLocalHistory,
} from './useSessionRecords';

async function invokeLegacySetModel(conn: any, sessionId: string, modelId: string): Promise<void> {
  if (typeof conn.unstable_setSessionModel === 'function') {
    await conn.unstable_setSessionModel({ sessionId, modelId });
  } else if (typeof conn.request === 'function') {
    await conn.request('session/set_model', { sessionId, modelId });
  } else {
    await conn.setSessionConfigOption({ sessionId, configId: 'model', value: modelId });
  }
}

export interface RunSetConfigOptionParams {
  configId: string;
  value: string;
  source?: ConfigOptionItem['source'];
  clientRef: { readonly current: { conn: any } | null };
  activeProviderRef: { readonly current: string };
  activeSessionRef: { readonly current: string | null };
  configOptionsRef: { current: ConfigOptionItem[] };
  configReqSeqRef: { current: number };
  setConfigOptions: (next: ConfigOptionItem[]) => void;
  setConfigBusyId: (id: string) => void;
  appendDiag: (ev: DiagEvent) => void;
}

export async function runSetConfigOption({
  configId,
  value,
  source,
  clientRef,
  activeProviderRef,
  activeSessionRef,
  configOptionsRef,
  configReqSeqRef,
  setConfigOptions,
  setConfigBusyId,
  appendDiag,
}: RunSetConfigOptionParams): Promise<void> {
  const capturedClient = clientRef.current;
  const capturedPid = activeProviderRef.current;
  const capturedSid = activeSessionRef.current;

  const commitOptions = (next: ConfigOptionItem[]) => {
    configOptionsRef.current = next;
    setConfigOptions(next);
    if (capturedPid) saveCachedConfigOptions(capturedPid, next);
  };

  const patchLocal = () => {
    const next = configOptionsRef.current.map((opt) =>
      opt.id === configId ? { ...opt, currentValue: value } : opt,
    );
    commitOptions(next);
  };

  // Draft mode (no active session yet): save selection locally & apply when first message is sent
  if (!capturedSid) {
    patchLocal();
    return;
  }
  if (!capturedClient?.conn) return;

  const reqSeq = ++configReqSeqRef.current;
  const isStillCurrent = () =>
    clientRef.current === capturedClient &&
    activeProviderRef.current === capturedPid &&
    activeSessionRef.current === capturedSid &&
    configReqSeqRef.current === reqSeq;

  setConfigBusyId(configId);
  try {
    if (source === 'legacyMode') {
      await capturedClient.conn.setSessionMode({ sessionId: capturedSid, modeId: value });
      if (!isStillCurrent()) return;
      patchLocal();
    } else if (source === 'legacyModel') {
      await invokeLegacySetModel(capturedClient.conn, capturedSid, value);
      if (!isStillCurrent()) return;
      patchLocal();
    } else {
      const res = await capturedClient.conn.setSessionConfigOption({
        sessionId: capturedSid,
        configId,
        value,
      });
      if (!isStillCurrent()) return;
      const nextOpts = extractConfigOptions(res);
      if (nextOpts.length > 0) {
        commitOptions(nextOpts);
      } else {
        patchLocal();
      }
    }
  } catch (err) {
    if (!isStillCurrent()) return;
    appendDiag({
      stream: 'lifecycle',
      text: `切换配置 (${configId}=${value}) 失败: ${err instanceof Error ? err.message : String(err)}`,
      ts: Date.now(),
    });
  } finally {
    if (isStillCurrent()) {
      setConfigBusyId('');
    }
  }
}

/**
 * Enqueue a permission prompt and synchronously keep pendingPermsRef in sync with React state
 * without performing any side effects inside a React setState updater.
 */
export function enqueuePendingPermission(
  params: RequestPermissionRequest,
  pendingPermsRef: { current: PendingPermission[] },
  setPendingPerms: (next: PendingPermission[]) => void,
  permSeqRef: { current: number },
): Promise<RequestPermissionResponse> {
  const permId = `perm_${Date.now()}_${++permSeqRef.current}`;
  return new Promise<RequestPermissionResponse>((resolve) => {
    let done = false;
    const entry: PendingPermission = {
      id: permId,
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: params.toolCall.toolCallId,
        title: params.toolCall.title,
        kind: params.toolCall.kind,
        rawInput: params.toolCall.rawInput,
      },
      options: params.options.map((o) => ({
        optionId: o.optionId,
        name: o.name,
        kind: o.kind,
      })),
      resolve: (chosenOptionId) => {
        if (done) return;
        done = true;
        const next = pendingPermsRef.current.filter((item) => item.id !== permId);
        if (next.length !== pendingPermsRef.current.length) {
          pendingPermsRef.current = next;
          setPendingPerms(next);
        }
        if (!chosenOptionId) {
          resolve({ outcome: { outcome: 'cancelled' } });
        } else {
          resolve({ outcome: { outcome: 'selected', optionId: chosenOptionId } });
        }
      },
    };
    const next = [...pendingPermsRef.current, entry];
    pendingPermsRef.current = next;
    setPendingPerms(next);
  });
}

/**
 * Cancel and remove stale pending permissions (all, or those matching `sessionId`).
 */
export function cancelPendingPermissions(
  pendingPermsRef: { current: PendingPermission[] },
  setPendingPerms: (next: PendingPermission[]) => void,
  sessionId?: string | null,
): number {
  const current = pendingPermsRef.current;
  if (current.length === 0) return 0;

  const toCancel: PendingPermission[] = [];
  const remaining: PendingPermission[] = [];
  for (const perm of current) {
    if (!sessionId || perm.sessionId === sessionId) {
      toCancel.push(perm);
    } else {
      remaining.push(perm);
    }
  }
  if (toCancel.length === 0) return 0;

  pendingPermsRef.current = remaining;
  setPendingPerms(remaining);
  for (const perm of toCancel) {
    perm.resolve(null);
  }
  return toCancel.length;
}

/**
 * Synchronize bridged subagent permission prompts (`toolCallId === "${runId}:${requestId}"`)
 * when the subagent clears/replaces its active `pendingPermission` (e.g. approved in SubagentsDrawer)
 * or reaches a terminal status (R10 F-08).
 */
export function syncSubagentPermission(
  pendingPermsRef: { current: PendingPermission[] },
  setPendingPerms: (next: PendingPermission[]) => void,
  runId: string,
  activeRequestId: string | null,
): number {
  const current = pendingPermsRef.current;
  if (current.length === 0) return 0;
  const prefix = `${runId}:`;
  const keepToolCallId = activeRequestId ? `${prefix}${activeRequestId}` : null;
  const toCancel: PendingPermission[] = [];
  const remaining: PendingPermission[] = [];
  for (const item of current) {
    if (item.toolCall.toolCallId.startsWith(prefix) && item.toolCall.toolCallId !== keepToolCallId) {
      toCancel.push(item);
    } else {
      remaining.push(item);
    }
  }
  if (toCancel.length === 0) return 0;
  pendingPermsRef.current = remaining;
  setPendingPerms(remaining);
  for (const item of toCancel) {
    item.resolve(null);
  }
  return toCancel.length;
}

/**
 * Resolve the targeted pending permission (or the head entry for `activeSessionId`) without letting
 * another session's queued prompt hijack or head-of-line block the active session (R10 F-09).
 */
export function resolvePendingPermissionForSession(
  pendingPermsRef: { current: PendingPermission[] },
  activeSessionId: string | null | undefined,
  optId: string | null,
  permId?: string,
): boolean {
  const target = permId
    ? pendingPermsRef.current.find((item) => item.id === permId)
    : activeSessionId
      ? pendingPermsRef.current.find((item) => item.sessionId === activeSessionId)
      : pendingPermsRef.current[0];
  if (!target) return false;
  target.resolve(optId);
  return true;
}
export interface HandleBackendRestartedParams {
  pendingPermsRef: { current: PendingPermission[] };
  setPendingPerms: (next: PendingPermission[]) => void;
  liveSessionIdsRef: { current: Set<string> };
  setStreamingState: (next: boolean) => void;
  appendDiag: (ev: DiagEvent) => void;
  reconnect: () => void | Promise<void>;
}

export function handleBackendRestarted({
  pendingPermsRef,
  setPendingPerms,
  liveSessionIdsRef,
  setStreamingState,
  appendDiag,
  reconnect,
}: HandleBackendRestartedParams): number {
  const cancelled = cancelPendingPermissions(pendingPermsRef, setPendingPerms);
  liveSessionIdsRef.current.clear();
  setStreamingState(false);
  appendDiag({
    stream: 'lifecycle',
    text: '检测到服务端已重启或重置连接，正在自动重新握手初始化…',
    ts: Date.now(),
  });
  void reconnect();
  return cancelled;
}

export interface RunSendPromptParams {
  clientRef: { readonly current: { conn: any } | null };
  activeSessionRef: { current: string | null };
  streamingRef: { readonly current: boolean };
  selectingSessionRef: { readonly current: boolean };
  sendSeqRef: { current: number };
  promptTextRef: { readonly current: string };
  pendingPermsRef: { current: PendingPermission[] };
  setPendingPerms: (next: PendingPermission[]) => void;
  setPromptText: React.Dispatch<React.SetStateAction<string>>;
  setStreamingState: (next: boolean) => void;
  setMessages: React.Dispatch<React.SetStateAction<ChatTurnItem[]>>;
  flushStreamingDeltas: () => void;
  createSessionOnAgent: (initialTitle?: string) => Promise<string | null>;
  autoTitleSession?: (sessionId: string, text: string) => void;
}

export async function runSendPrompt({
  clientRef,
  activeSessionRef,
  streamingRef,
  selectingSessionRef,
  sendSeqRef,
  promptTextRef,
  pendingPermsRef,
  setPendingPerms,
  setPromptText,
  setStreamingState,
  setMessages,
  flushStreamingDeltas,
  createSessionOnAgent,
  autoTitleSession,
}: RunSendPromptParams): Promise<void> {
  const client = clientRef.current;
  const text = promptTextRef.current.trim();
  if (!client?.conn || !text || streamingRef.current || selectingSessionRef.current) return;

  // Synchronously acquire send lock before any async session/new or prompt RPC (F-11)
  const sendSeq = ++sendSeqRef.current;
  setStreamingState(true);
  setPromptText('');

  let sid: string | null = null;
  try {
    sid = activeSessionRef.current;
    if (!sid) {
      sid = await createSessionOnAgent(text.replace(/\s+/g, ' ').slice(0, 28));
      if (!sid || clientRef.current !== client || sendSeqRef.current !== sendSeq) {
        if (!sid && clientRef.current === client && sendSeqRef.current === sendSeq) {
          setPromptText(text);
        }
        return;
      }
    }

    activeSessionRef.current = sid;
    setMessages((prev) => [
      ...prev,
      { id: `u_${Date.now()}`, role: 'user', text, ts: Date.now() },
    ]);

    // Auto-title fresh "新对话" sessions from the first user prompt
    autoTitleSession?.(sid, text);

    const res = await client.conn.prompt({
      sessionId: sid,
      prompt: [{ type: 'text', text }],
    });
    if (clientRef.current !== client || sendSeqRef.current !== sendSeq) return;
    flushStreamingDeltas();
    setMessages((prev) => {
      if (!prev.length) return prev;
      const copy = [...prev];
      const last = copy[copy.length - 1];
      if (last.role === 'assistant') {
        copy[copy.length - 1] = { ...last, stopReason: res.stopReason };
      }
      return copy;
    });
  } catch (err) {
    if (clientRef.current !== client || sendSeqRef.current !== sendSeq) return;
    flushStreamingDeltas();
    const msg = err instanceof Error ? err.message : String(err);
    setMessages((prev) => [
      ...prev,
      { id: `err_${Date.now()}`, role: 'system', text: `执行出错：${msg}`, ts: Date.now() },
    ]);
  } finally {
    if (clientRef.current === client && sendSeqRef.current === sendSeq) {
      if (sid) {
        cancelPendingPermissions(pendingPermsRef, setPendingPerms, sid);
      }
      setStreamingState(false);
    }
  }
}

export interface SessionLifecycleBridge {
  resetForProvider: () => void;
  loadProviderSessions: (
    providerId: string,
    client: HttpAcpClient,
    initRes: InitializeResponse,
    isCurrentClient: () => boolean,
  ) => Promise<void>;
  upsertSession: (summary: SessionSummary) => void;
  updateSessionTitle: (sessionId: string, title: string, updatedAt?: string) => void;
  autoTitleSession: (sessionId: string, text: string) => void;
  setSessionView: (view: 'list' | 'trash') => void;
}

interface UseAcpConnectionParams {
  activeProviderId: string;
  activeProviderRef: React.RefObject<string>;
  cwdInputRef: React.RefObject<string>;
  providersRef: React.RefObject<PublicProvider[]>;
  settingsRef: React.RefObject<AppSettings>;
  promptTextRef: React.RefObject<string>;
  setActiveProviderId: (id: string) => void;
  setCwdInput: (cwd: string) => void;
  setPromptText: React.Dispatch<React.SetStateAction<string>>;
  loadMetadata: () => Promise<{
    providers: PublicProvider[];
    defaultId: string;
    settings: AppSettings;
  }>;
  sessionBridgeRef: React.RefObject<SessionLifecycleBridge | null>;
}

export function useAcpConnection({
  activeProviderId,
  activeProviderRef,
  cwdInputRef,
  providersRef,
  settingsRef,
  promptTextRef,
  setActiveProviderId,
  setCwdInput,
  setPromptText,
  loadMetadata,
  sessionBridgeRef,
}: UseAcpConnectionParams) {
  const [connState, setConnState] = useState<'disconnected' | 'connecting' | 'connected' | 'reconnecting'>('disconnected');
  const [connDetail, setConnDetail] = useState<string>('');
  const [agentTitle, setAgentTitle] = useState<string>('');

  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [configOptions, setConfigOptions] = useState<ConfigOptionItem[]>([]);
  const [configBusyId, setConfigBusyId] = useState<string>('');
  const [usage, setUsage] = useState<{ used: number; size: number } | null>(null);

  const [messages, setMessages] = useState<ChatTurnItem[]>([]);
  const [streaming, setStreaming] = useState<boolean>(false);
  const [pendingPerms, setPendingPerms] = useState<PendingPermission[]>([]);
  const [diagEvents, setDiagEvents] = useState<DiagEvent[]>([]);

  const clientRef = useRef<HttpAcpClient | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  activeSessionRef.current = activeSessionId;
  const configOptionsRef = useRef<ConfigOptionItem[]>(configOptions);
  configOptionsRef.current = configOptions;
  const streamingRef = useRef<boolean>(false);
  const sendSeqRef = useRef<number>(0);
  const messagesRef = useRef<ChatTurnItem[]>(messages);
  messagesRef.current = messages;
  const pendingPermsRef = useRef<PendingPermission[]>([]);
  const permSeqRef = useRef<number>(0);
  const selectReqIdRef = useRef<number>(0);
  const configReqSeqRef = useRef<number>(0);
  const selectingSessionRef = useRef<boolean>(false);
  const liveSessionIdsRef = useRef<Set<string>>(new Set());
  const connectProviderRef = useRef<(providerId: string) => Promise<void>>(async () => {});
  const deltaQueueRef = useRef<{ text: string; thought: string }>({ text: '', thought: '' });
  const deltaRafRef = useRef<number | null>(null);

  const setStreamingState = useCallback((next: boolean) => {
    streamingRef.current = next;
    setStreaming(next);
  }, []);

  const appendDiag = useCallback((ev: DiagEvent) => {
    setDiagEvents((prev) => [...prev.slice(-199), ev]);
  }, []);

  const clearDiagEvents = useCallback(() => {
    setDiagEvents([]);
  }, []);

  const clearStreamingDeltas = useCallback(() => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    deltaQueueRef.current.text = '';
    deltaQueueRef.current.thought = '';
  }, []);

  const flushStreamingDeltas = useCallback(() => {
    if (deltaRafRef.current !== null) {
      window.cancelAnimationFrame(deltaRafRef.current);
      deltaRafRef.current = null;
    }
    const textDelta = deltaQueueRef.current.text;
    const thoughtDelta = deltaQueueRef.current.thought;
    if (!textDelta && !thoughtDelta) return;
    deltaQueueRef.current.text = '';
    deltaQueueRef.current.thought = '';

    setMessages((prev) => {
      const next = [...prev];
      let last = next[next.length - 1];
      if (!last || last.role !== 'assistant') {
        last = {
          id: `a_${Date.now()}_${Math.random()}`,
          role: 'assistant',
          text: textDelta,
          thought: thoughtDelta,
          toolCalls: [],
          ts: Date.now(),
        };
        next.push(last);
      } else {
        next[next.length - 1] = {
          ...last,
          text: textDelta ? last.text + textDelta : last.text,
          thought: thoughtDelta ? (last.thought || '') + thoughtDelta : last.thought,
        };
      }
      return next;
    });
  }, []);

  const enqueueStreamingDelta = useCallback(
    (field: 'text' | 'thought', chunk: string) => {
      if (!chunk) return;
      deltaQueueRef.current[field] += chunk;
      if (deltaRafRef.current === null) {
        deltaRafRef.current = window.requestAnimationFrame(flushStreamingDeltas);
      }
    },
    [flushStreamingDeltas],
  );

  useEffect(() => {
    return () => {
      if (deltaRafRef.current !== null) {
        window.cancelAnimationFrame(deltaRafRef.current);
        deltaRafRef.current = null;
      }
    };
  }, []);

  // Debounce local persistence during streaming and flush on settle / pagehide (F-09, F-07)
  useEffect(() => {
    if (selectingSessionRef.current) return;
    if (!activeProviderId || !activeSessionId || messages.length === 0) return;
    const delay = streaming ? 1500 : 150;
    const timer = window.setTimeout(() => {
      if (selectingSessionRef.current) return;
      if (
        activeProviderRef.current !== activeProviderId ||
        activeSessionRef.current !== activeSessionId
      ) {
        return;
      }
      saveLocalHistory(activeProviderId, activeSessionId, messagesRef.current);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [activeProviderId, activeSessionId, messages, streaming, activeProviderRef]);

  useEffect(() => {
    const flushOnPageHide = () => {
      if (selectingSessionRef.current) return;
      const pid = activeProviderRef.current;
      const sid = activeSessionRef.current;
      const msgs = messagesRef.current;
      if (pid && sid && msgs.length > 0) {
        saveLocalHistory(pid, sid, msgs);
      }
    };
    window.addEventListener('pagehide', flushOnPageHide);
    return () => window.removeEventListener('pagehide', flushOnPageHide);
  }, [activeProviderRef]);

  const commitConfigOptions = useCallback((next: ConfigOptionItem[]) => {
    configOptionsRef.current = next;
    setConfigOptions(next);
  }, []);

  const resetActiveSession = useCallback(() => {
    const prevSid = activeSessionRef.current;
    if (prevSid) {
      cancelPendingPermissions(pendingPermsRef, setPendingPerms, prevSid);
    }
    clearStreamingDeltas();
    selectReqIdRef.current += 1;
    configReqSeqRef.current += 1;
    selectingSessionRef.current = false;
    activeSessionRef.current = null;
    messagesRef.current = [];
    setConfigBusyId('');
    setActiveSessionId(null);
    setMessages([]);
    setUsage(null);
  }, [clearStreamingDeltas]);

  const handleSessionClosed = useCallback((sessionId: string) => {
    liveSessionIdsRef.current.delete(sessionId);
    cancelPendingPermissions(pendingPermsRef, setPendingPerms, sessionId);
  }, []);

  const handleSessionUpdate = useCallback(
    (notification: any) => {
      const upd = notification?.update;
      if (!upd) return;
      const kind = upd.sessionUpdate;

      // session_info_update applies to any session listed in the sidebar
      if (kind === 'session_info_update' && upd.title) {
        sessionBridgeRef.current?.updateSessionTitle(notification.sessionId, upd.title, upd.updatedAt);
        return;
      }

      // All other updates strictly belong to the active session (F-16)
      if (!notification?.sessionId || notification.sessionId !== activeSessionRef.current) {
        return;
      }

      if (kind === 'config_option_update' && Array.isArray(upd.configOptions)) {
        const mapped = upd.configOptions.map((o: any) => ({ ...o, source: 'configOption' as const }));
        commitConfigOptions(mapped);
        if (activeProviderRef.current) saveCachedConfigOptions(activeProviderRef.current, mapped);
        return;
      }
      if (kind === 'current_mode_update' && typeof upd.currentModeId === 'string') {
        const next = configOptionsRef.current.map((opt) =>
          classifyConfigOption(opt) === 'mode'
            ? { ...opt, currentValue: upd.currentModeId }
            : opt,
        );
        commitConfigOptions(next);
        return;
      }
      if (kind === 'usage_update') {
        setUsage({ used: Number(upd.used || 0), size: Number(upd.size || 0) });
        return;
      }

      if (kind === 'user_message_chunk') {
        const txt = upd.content?.type === 'text' ? upd.content.text : '';
        if (!txt) return;
        flushStreamingDeltas();
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.role === 'user') {
            next[next.length - 1] = { ...last, text: last.text + txt };
          } else {
            next.push({ id: `u_${Date.now()}_${Math.random()}`, role: 'user', text: txt, ts: Date.now() });
          }
          return next;
        });
        return;
      }

      if (kind === 'agent_message_chunk') {
        if (upd.content?.type === 'text' && upd.content.text) {
          enqueueStreamingDelta('text', String(upd.content.text));
        }
        return;
      }

      if (kind === 'agent_thought_chunk') {
        if (upd.content?.type === 'text' && upd.content.text) {
          enqueueStreamingDelta('thought', String(upd.content.text));
        }
        return;
      }

      if (kind !== 'tool_call' && kind !== 'tool_call_update') {
        return;
      }

      flushStreamingDeltas();
      setMessages((prev) => {
        const next = [...prev];
        let last = next[next.length - 1];
        if (!last || last.role !== 'assistant') {
          last = {
            id: `a_${Date.now()}_${Math.random()}`,
            role: 'assistant',
            text: '',
            thought: '',
            toolCalls: [],
            ts: Date.now(),
          };
          next.push(last);
        } else {
          last = { ...last, toolCalls: [...(last.toolCalls || [])] };
          next[next.length - 1] = last;
        }

        if (kind === 'tool_call') {
          const tc: ToolCallItem = {
            toolCallId: upd.toolCallId,
            title: upd.title || upd.name || upd.toolCallId,
            kind: upd.kind,
            status: upd.status || 'in_progress',
            rawInput: upd.rawInput,
          };
          const idx = last.toolCalls!.findIndex((x) => x.toolCallId === tc.toolCallId);
          if (idx >= 0) last.toolCalls![idx] = { ...last.toolCalls![idx], ...tc };
          else last.toolCalls!.push(tc);
        } else if (kind === 'tool_call_update') {
          const idx = last.toolCalls!.findIndex((x) => x.toolCallId === upd.toolCallId);
          let outTxt = '';
          if (Array.isArray(upd.content)) {
            outTxt = upd.content
              .map((c: any) => (c?.type === 'content' && c.content?.type === 'text' ? c.content.text : ''))
              .filter(Boolean)
              .join('\n');
          } else if (upd.rawOutput) {
            outTxt = typeof upd.rawOutput === 'string' ? upd.rawOutput : JSON.stringify(upd.rawOutput, null, 2);
          }
          if (idx >= 0) {
            last.toolCalls![idx] = {
              ...last.toolCalls![idx],
              title: upd.title ?? last.toolCalls![idx].title,
              status: upd.status ?? last.toolCalls![idx].status,
              outputText: outTxt || last.toolCalls![idx].outputText,
            };
          } else {
            last.toolCalls!.push({
              toolCallId: upd.toolCallId,
              title: upd.title || upd.toolCallId,
              status: upd.status || 'in_progress',
              outputText: outTxt,
            });
          }
        }
        return next;
      });
    },
    [activeProviderRef, commitConfigOptions, enqueueStreamingDelta, flushStreamingDeltas, sessionBridgeRef],
  );

  const connectProvider = useCallback(
    async (providerId: string) => {
      // Cancel & drain any pending permissions from previous provider connection (F-25)
      cancelPendingPermissions(pendingPermsRef, setPendingPerms);
      clearStreamingDeltas();
      selectReqIdRef.current += 1;
      configReqSeqRef.current += 1;
      selectingSessionRef.current = false;
      sendSeqRef.current += 1;
      liveSessionIdsRef.current.clear();
      activeSessionRef.current = null;
      activeProviderRef.current = providerId;

      clientRef.current?.disconnect();
      clientRef.current = null;
      setStreamingState(false);
      setConfigBusyId('');
      setActiveProviderId(providerId);
      setActiveSessionId(null);
      sessionBridgeRef.current?.resetForProvider();
      setMessages([]);
      commitConfigOptions([]);
      setUsage(null);
      setAgentTitle('');
      setDiagEvents([]);
      setConnDetail('');

      const prov = providersRef.current.find((p) => p.id === providerId);
      const targetCwd =
        prov?.defaultCwd ||
        settingsRef.current.favoriteCwds?.[0] ||
        settingsRef.current.allowedCwds?.[0] ||
        '/';
      setCwdInput(targetCwd);
      commitConfigOptions(loadCachedConfigOptions(providerId, prov));

      let client!: HttpAcpClient;
      client = new HttpAcpClient(providerId, getSavedToken(), {
        onSessionUpdate: (notification) => {
          if (clientRef.current !== client) return;
          handleSessionUpdate(notification);
        },
        onRequestPermission: async (params) => {
          if (clientRef.current !== client) {
            return { outcome: { outcome: 'cancelled' } };
          }
          const auto = tryAutoApprovePermission(params, settingsRef.current.permissionPolicy);
          if (auto) return auto;
          return await enqueuePendingPermission(params, pendingPermsRef, setPendingPerms, permSeqRef);
        },
        onDiag: (ev) => {
          if (clientRef.current !== client) return;
          appendDiag(ev);
        },
        onConnectionState: (st, detail) => {
          if (clientRef.current !== client) return;
          if (st === 'reconnecting' || st === 'disconnected') {
            liveSessionIdsRef.current.clear();
          }
          setConnState(st);
          setConnDetail(detail || '');
        },
        onBackendRestarted: () => {
          if (clientRef.current !== client) return;
          handleBackendRestarted({
            pendingPermsRef,
            setPendingPerms,
            liveSessionIdsRef,
            setStreamingState,
            appendDiag,
            reconnect: () => connectProviderRef.current(providerId),
          });
        },
      });
      clientRef.current = client;

      try {
        const initRes = await client.connect();
        if (clientRef.current !== client) return;
        setAgentTitle(
          `${initRes.agentInfo?.title || initRes.agentInfo?.name || providerId}${
            initRes.agentInfo?.version ? ` v${initRes.agentInfo.version}` : ''
          }`,
        );
        await loadMetadata();
        if (clientRef.current !== client) return;

        await sessionBridgeRef.current?.loadProviderSessions(
          providerId,
          client,
          initRes,
          () => clientRef.current === client,
        );
      } catch (err) {
        if (clientRef.current !== client) return;
        clientRef.current = null;
        client.disconnect();
        const msg = err instanceof Error ? err.message : String(err);
        setConnState('disconnected');
        setConnDetail(msg);
        appendDiag({ stream: 'lifecycle', text: `连接失败：${msg}`, ts: Date.now() });
      }
    },
    [
      activeProviderRef,
      appendDiag,
      clearStreamingDeltas,
      commitConfigOptions,
      handleSessionUpdate,
      loadMetadata,
      providersRef,
      sessionBridgeRef,
      setActiveProviderId,
      setCwdInput,
      setStreamingState,
      settingsRef,
    ],
  );
  connectProviderRef.current = connectProvider;

  const disconnectProvider = useCallback(
    (reason?: string) => {
      cancelPendingPermissions(pendingPermsRef, setPendingPerms);
      clearStreamingDeltas();
      selectReqIdRef.current += 1;
      configReqSeqRef.current += 1;
      selectingSessionRef.current = false;
      sendSeqRef.current += 1;
      liveSessionIdsRef.current.clear();
      activeSessionRef.current = null;

      const prevClient = clientRef.current;
      clientRef.current = null;
      prevClient?.disconnect();

      setStreamingState(false);
      setConfigBusyId('');
      setActiveSessionId(null);
      setConnState('disconnected');
      setConnDetail(reason || '');
    },
    [clearStreamingDeltas, setStreamingState],
  );

  const handleStartDraft = useCallback(() => {
    if (streamingRef.current) return;
    resetActiveSession();
    sessionBridgeRef.current?.setSessionView('list');
    const pid = activeProviderRef.current;
    const prov = providersRef.current.find((p) => p.id === pid);
    if (pid && configOptionsRef.current.length === 0) {
      commitConfigOptions(loadCachedConfigOptions(pid, prov));
    }
  }, [activeProviderRef, commitConfigOptions, providersRef, resetActiveSession, sessionBridgeRef]);

  const createSessionOnAgent = useCallback(
    async (initialTitle?: string): Promise<string | null> => {
      const client = clientRef.current;
      if (!client?.conn) return null;
      const pid = activeProviderRef.current;
      const targetCwd =
        cwdInputRef.current.trim() ||
        providersRef.current.find((p) => p.id === pid)?.defaultCwd ||
        settingsRef.current.favoriteCwds?.[0] ||
        settingsRef.current.allowedCwds?.[0] ||
        '/';
      const draftSelections = configOptionsRef.current.map((o) => ({
        id: o.id,
        value: String(o.currentValue ?? ''),
        source: o.source,
      }));
      const reqId = ++selectReqIdRef.current;
      selectingSessionRef.current = false;
      try {
        const res = await client.conn.newSession({ cwd: targetCwd, mcpServers: [] });
        if (clientRef.current !== client || selectReqIdRef.current !== reqId) return null;
        liveSessionIdsRef.current.add(res.sessionId);
        clearStreamingDeltas();
        activeSessionRef.current = res.sessionId;
        sessionBridgeRef.current?.setSessionView('list');
        setActiveSessionId(res.sessionId);
        setUsage(null);

        let latestOpts = extractConfigOptions(res);
        // Apply any Model / Effort / Mode choices the user picked before the session existed
        for (const sel of draftSelections) {
          const cur = latestOpts.find((o) => o.id === sel.id);
          if (!cur || !sel.value || String(cur.currentValue) === sel.value) continue;
          try {
            if (cur.source === 'legacyMode') {
              await client.conn.setSessionMode({ sessionId: res.sessionId, modeId: sel.value });
              latestOpts = latestOpts.map((o) => (o.id === sel.id ? { ...o, currentValue: sel.value } : o));
            } else if (cur.source === 'legacyModel') {
              await invokeLegacySetModel(client.conn, res.sessionId, sel.value);
              latestOpts = latestOpts.map((o) => (o.id === sel.id ? { ...o, currentValue: sel.value } : o));
            } else {
              const setRes = await client.conn.setSessionConfigOption({
                sessionId: res.sessionId,
                configId: sel.id,
                value: sel.value,
              });
              const updated = extractConfigOptions(setRes);
              if (updated.length > 0) latestOpts = updated;
            }
          } catch {
            // ignore stale cached value if agent no longer supports it
          }
        }

        if (clientRef.current !== client || selectReqIdRef.current !== reqId) return null;
        commitConfigOptions(latestOpts);
        if (pid) saveCachedConfigOptions(pid, latestOpts);
        sessionBridgeRef.current?.upsertSession({
          sessionId: res.sessionId,
          cwd: targetCwd,
          title: initialTitle || '新对话',
          updatedAt: new Date().toISOString(),
        });
        return res.sessionId;
      } catch (err) {
        if (clientRef.current !== client) return null;
        const msg = err instanceof Error ? err.message : String(err);
        setMessages((prev) => [
          ...prev,
          { id: `err_${Date.now()}`, role: 'system', text: `创建会话失败：${msg}`, ts: Date.now() },
        ]);
        return null;
      }
    },
    [activeProviderRef, clearStreamingDeltas, commitConfigOptions, cwdInputRef, providersRef, sessionBridgeRef, settingsRef],
  );

  const handleSelectSession = useCallback(
    async (s: SessionSummary) => {
      const client = clientRef.current;
      if (!client?.conn || streamingRef.current) return;
      const pid = activeProviderRef.current;
      const reqId = ++selectReqIdRef.current;
      configReqSeqRef.current += 1;
      selectingSessionRef.current = true;
      const caps = (client.initResult?.agentCapabilities || {}) as any;
      clearStreamingDeltas();
      setConfigBusyId('');
      // Synchronously switch messages BEFORE activeSessionId so stale messages from the
      // previous session can never be written under the newly selected session key (F-07).
      const initialMsgs = caps?.loadSession ? [] : loadLocalHistory(pid, s.sessionId);
      messagesRef.current = initialMsgs;
      setMessages(initialMsgs);
      activeSessionRef.current = s.sessionId;
      setActiveSessionId(s.sessionId);
      setCwdInput(s.cwd);
      setUsage(null);

      try {
        if (caps.loadSession) {
          const res = await client.conn.loadSession({ sessionId: s.sessionId, cwd: s.cwd, mcpServers: [] });
          if (selectReqIdRef.current !== reqId || clientRef.current !== client) return;
          liveSessionIdsRef.current.add(s.sessionId);
          flushStreamingDeltas();
          const extracted = extractConfigOptions(res);
          if (extracted.length > 0) {
            commitConfigOptions(extracted);
            if (pid) saveCachedConfigOptions(pid, extracted);
          }
        } else if (caps.sessionCapabilities?.resume) {
          if (!liveSessionIdsRef.current.has(s.sessionId)) {
            try {
              const res = await client.conn.resumeSession({ sessionId: s.sessionId, cwd: s.cwd, mcpServers: [] });
              if (selectReqIdRef.current !== reqId || clientRef.current !== client) return;
              liveSessionIdsRef.current.add(s.sessionId);
              const extracted = extractConfigOptions(res);
              if (extracted.length > 0) {
                commitConfigOptions(extracted);
                if (pid) saveCachedConfigOptions(pid, extracted);
              }
            } catch (resumeErr) {
              if (selectReqIdRef.current !== reqId || clientRef.current !== client) return;
              const resumeMsg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr);
              if (/already active/i.test(resumeMsg)) {
                liveSessionIdsRef.current.add(s.sessionId);
              } else {
                throw resumeErr;
              }
            }
          }
          setMessages(loadLocalHistory(pid, s.sessionId));
        } else {
          setMessages(loadLocalHistory(pid, s.sessionId));
        }
      } catch (err) {
        if (selectReqIdRef.current !== reqId || clientRef.current !== client) return;
        setMessages([
          ...loadLocalHistory(pid, s.sessionId),
          {
            id: `sys_${Date.now()}`,
            role: 'system',
            text: `恢复会话提示：${err instanceof Error ? err.message : String(err)}`,
            ts: Date.now(),
          },
        ]);
      } finally {
        if (selectReqIdRef.current === reqId) {
          selectingSessionRef.current = false;
        }
      }
    },
    [activeProviderRef, clearStreamingDeltas, commitConfigOptions, flushStreamingDeltas, setCwdInput],
  );

  const handleSend = useCallback(async () => {
    await runSendPrompt({
      clientRef,
      activeSessionRef,
      streamingRef,
      selectingSessionRef,
      sendSeqRef,
      promptTextRef,
      pendingPermsRef,
      setPendingPerms,
      setPromptText,
      setStreamingState,
      setMessages,
      flushStreamingDeltas,
      createSessionOnAgent,
      autoTitleSession: (sid, text) => sessionBridgeRef.current?.autoTitleSession(sid, text),
    });
  }, [createSessionOnAgent, flushStreamingDeltas, promptTextRef, sessionBridgeRef, setPromptText, setStreamingState]);

  const handleCancel = useCallback(async () => {
    const client = clientRef.current;
    const sid = activeSessionRef.current;
    if (client?.conn && sid) {
      try {
        await client.conn.cancel({ sessionId: sid });
      } catch {
        // ignore
      }
    }
    cancelPendingPermissions(pendingPermsRef, setPendingPerms, sid);
  }, []);

  const handleSetConfigOption = useCallback(
    async (configId: string, value: string, source?: ConfigOptionItem['source']) => {
      await runSetConfigOption({
        configId,
        value,
        source,
        clientRef,
        activeProviderRef,
        activeSessionRef,
        configOptionsRef,
        configReqSeqRef,
        setConfigOptions: commitConfigOptions,
        setConfigBusyId,
        appendDiag,
      });
    },
    [activeProviderRef, appendDiag, commitConfigOptions],
  );

  const handleResolvePermission = useCallback((optId: string | null, permId?: string) => {
    resolvePendingPermissionForSession(pendingPermsRef, activeSessionRef.current, optId, permId);
  }, []);

  const handleSubagentPermSync = useCallback((runId: string, activeRequestId: string | null) => {
    syncSubagentPermission(pendingPermsRef, setPendingPerms, runId, activeRequestId);
  }, []);

  return {
    clientRef,
    activeSessionRef,
    streamingRef,
    connState,
    connDetail,
    agentTitle,
    activeSessionId,
    configOptions,
    configBusyId,
    usage,
    messages,
    setMessages,
    streaming,
    pendingPerms,
    diagEvents,
    appendDiag,
    clearDiagEvents,
    resetActiveSession,
    handleSessionClosed,
    connectProvider,
    disconnectProvider,
    handleStartDraft,
    createSessionOnAgent,
    handleSelectSession,
    handleSend,
    handleCancel,
    handleSetConfigOption,
    handleResolvePermission,
    handleSubagentPermSync,
  };
}
