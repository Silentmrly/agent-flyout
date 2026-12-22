import { contextBridge, ipcRenderer } from 'electron';
import type { Bridge } from '../shared/contract';

// Runs sandboxed: only types may be imported from our own files.
const bridge: Bridge = {
  invoke: (name, input) => ipcRenderer.invoke(`af:${name}`, input),
  on: (event, cb) => {
    const listener = (_e: unknown, payload: unknown) => cb(payload);
    ipcRenderer.on(`af:${event}`, listener);
    return () => ipcRenderer.off(`af:${event}`, listener);
  }
};

contextBridge.exposeInMainWorld('flyout', bridge);
