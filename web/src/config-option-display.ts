import type { ConfigOptionItem, ConfigSelectChoice } from './types';

export type ConfigOptionKind =
  | 'model'
  | 'effort'
  | 'tools_mode'
  | 'collaboration_mode'
  | 'mode'
  | 'other';

export const EFFORT_DESCS: Record<string, string> = {
  off: '不启用深度思考，响应最快',
  none: '不启用深度思考，响应最快',
  low: '轻量推理，响应更快',
  medium: '平衡速度与推理深度',
  high: '深入推理，适合复杂问题',
  xhigh: '超高深度推理，适合高难度任务',
  extra: '超高深度推理，适合高难度任务',
  max: '极限深度推理，适合最难问题',
  ultra: '最高深度推理并自动拆分任务',
};

export const MODE_LABELS: Record<string, { name: string; desc: string }> = {
  default: { name: '默认询问', desc: '编辑文件与执行命令前先向你请示' },
  'accept-edits': { name: '自动允许编辑', desc: '工作区内改文件不询问，执行命令仍询问' },
  auto: { name: '自动放行常规', desc: '编辑与安全命令自动执行，高危操作才询问' },
  plan: { name: '仅规划不修改', desc: '先制定执行方案，不直接改动代码' },
  'read-only': { name: '只读模式', desc: '修改文件或联网操作前必须审批' },
  'workspace-write': { name: '允许修改工作区', desc: '工作区内可直接修改，越界或联网前需审批' },
  agent: { name: '智能审查', desc: '仅在检测到潜在高危操作时询问' },
};

export const COLLAB_LABELS: Record<string, { name: string; desc: string }> = {
  default: { name: '直接执行', desc: '按常规对话直接完成任务' },
  plan: { name: '先做规划', desc: '动手修改前先输出完整计划' },
};

export const TOOLS_MODE_LABELS: Record<string, { name: string; desc: string }> = {
  'coding-agent': { name: '编程代理（含工具）', desc: '启用文件读写、搜索与终端工具，写操作前弹审批' },
  'chat-only': { name: '纯对话（无工具）', desc: '仅输出对话与思考流，不执行任何本地工具' },
};

export const GROUP_LABELS: Record<string, string> = {
  'DeepSeek API': 'DeepSeek 官方接口',
  'DeepSeek Account': 'DeepSeek 账号额度',
};

export function isEffortOption(opt: ConfigOptionItem): boolean {
  const cat = (opt.category || opt.id || '').toLowerCase();
  return (
    cat === 'thought_level' ||
    cat === 'reasoning_effort' ||
    cat === 'thinking_level' ||
    cat.includes('effort') ||
    cat.includes('thought') ||
    cat.includes('thinking')
  );
}

export function classifyConfigOption(opt: ConfigOptionItem): ConfigOptionKind {
  const id = (opt.id || '').toLowerCase();
  const cat = (opt.category || id).toLowerCase();
  if (id === 'tools_mode' || cat === 'tools_mode' || cat === '_tools_mode') {
    return 'tools_mode';
  }
  if (id === 'collaboration_mode' || cat === 'collaboration_mode') {
    return 'collaboration_mode';
  }
  if (cat === 'model') return 'model';
  if (isEffortOption(opt)) return 'effort';
  if (cat === 'mode') return 'mode';
  return 'other';
}

export function getConfigLabel(opt: ConfigOptionItem): string {
  switch (classifyConfigOption(opt)) {
    case 'model':
      return '模型';
    case 'effort':
      return '思考深度';
    case 'mode':
      return '权限模式';
    case 'collaboration_mode':
      return '协作模式';
    case 'tools_mode':
      return '工具模式';
    default:
      return opt.name || opt.id;
  }
}

export function localizeChoice(
  opt: ConfigOptionItem,
  choice: ConfigSelectChoice,
): { name: string; desc?: string } {
  const kind = classifyConfigOption(opt);
  const valKey = choice.value.toLowerCase();
  const nameKey = choice.name.toLowerCase();

  // Keep model names and reasoning effort levels verbatim; only attach Chinese descriptions.
  if (kind === 'model') {
    return { name: choice.name, desc: choice.description || undefined };
  }
  if (kind === 'effort') {
    return {
      name: choice.name,
      desc: EFFORT_DESCS[valKey] || EFFORT_DESCS[nameKey] || choice.description || undefined,
    };
  }
  if (kind === 'mode') {
    const hit = MODE_LABELS[valKey] || MODE_LABELS[nameKey];
    if (hit) return hit;
  } else if (kind === 'collaboration_mode') {
    const hit = COLLAB_LABELS[valKey] || COLLAB_LABELS[nameKey];
    if (hit) return hit;
  } else if (kind === 'tools_mode') {
    const hit = TOOLS_MODE_LABELS[valKey];
    if (hit) return hit;
  }
  return { name: choice.name, desc: choice.description || undefined };
}
