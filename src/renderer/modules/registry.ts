import type React from 'react';
import type { FullStatePayload, WidgetModuleMeta } from '../../shared/types';

export interface WidgetModuleProps {
  state: FullStatePayload;
  onRefresh: () => void;
  onSwitchModule: (moduleId: string) => void;
}

export interface RegisteredWidgetModule {
  meta: WidgetModuleMeta;
  Component: React.FC<WidgetModuleProps>;
}

const registryMap = new Map<string, RegisteredWidgetModule>();

export function registerWidgetModule(mod: RegisteredWidgetModule): void {
  registryMap.set(mod.meta.id, mod);
}

export function getRegisteredModules(enabledIds?: string[], order?: string[]): RegisteredWidgetModule[] {
  const all = Array.from(registryMap.values());
  const orderIndex = new Map<string, number>();
  (order || []).forEach((id, idx) => orderIndex.set(id, idx));

  return all
    .filter(m => !enabledIds || enabledIds.includes(m.meta.id))
    .sort((a, b) => (orderIndex.get(a.meta.id) ?? 999) - (orderIndex.get(b.meta.id) ?? 999));
}

export function getAllAvailableModules(): RegisteredWidgetModule[] {
  return Array.from(registryMap.values());
}
