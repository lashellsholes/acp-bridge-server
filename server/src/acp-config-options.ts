export interface AcpConfigOptionItem {
  id: string;
  name: string;
  description?: string;
}

export function flattenConfigOptions(rawOpts: unknown): AcpConfigOptionItem[] {
  if (!Array.isArray(rawOpts)) return [];
  const out: AcpConfigOptionItem[] = [];
  const seen = new Set<string>();
  const pushOpt = (item: any) => {
    const id = typeof item?.value === 'string' ? item.value.trim() : '';
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: typeof item?.name === 'string' && item.name.trim() ? item.name.trim() : id,
      ...(typeof item?.description === 'string' && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
    });
  };
  for (const item of rawOpts) {
    if (item && typeof item === 'object') {
      if (Array.isArray((item as any).options)) {
        for (const sub of (item as any).options) pushOpt(sub);
      } else {
        pushOpt(item);
      }
    }
  }
  return out;
}

export function isEffortConfigCategory(categoryOrId: unknown): boolean {
  const cat = String(categoryOrId || '').toLowerCase();
  return (
    cat === 'thought_level' ||
    cat === 'reasoning_effort' ||
    cat === 'thinking_level' ||
    cat.includes('effort') ||
    cat.includes('thought') ||
    cat.includes('thinking')
  );
}

export function findModelConfigOption(
  configOptions: ReadonlyArray<Record<string, any>>,
): Record<string, any> | undefined {
  return configOptions.find(
    (o) => String(o?.category || o?.id || '').toLowerCase() === 'model',
  );
}

export function findModeConfigOption(
  configOptions: ReadonlyArray<Record<string, any>>,
): Record<string, any> | undefined {
  return configOptions.find(
    (o) => String(o?.category || o?.id || '').toLowerCase() === 'mode',
  );
}

export function findEffortConfigOption(
  configOptions: ReadonlyArray<Record<string, any>>,
): Record<string, any> | undefined {
  return configOptions.find((o) => isEffortConfigCategory(o?.category || o?.id));
}
