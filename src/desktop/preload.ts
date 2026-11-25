import { contextBridge, ipcRenderer } from 'electron';
import type { Change, DesktopRequest } from './protocol';

contextBridge.exposeInMainWorld('codemap', {
    request: (request: DesktopRequest) => ipcRenderer.invoke('codemap:request', request),
    onChange: (listener: (change: Change) => void) => {
        const callback = (_event: Electron.IpcRendererEvent, change: Change) => listener(change);
        ipcRenderer.on('codemap:change', callback);
        return () => ipcRenderer.removeListener('codemap:change', callback);
    }
});
