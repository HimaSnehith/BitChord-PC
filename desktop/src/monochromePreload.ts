import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('MonochromeBridge', {
  onChallenge: (payload: unknown) => ipcRenderer.send('bitchord-monochrome:challenge', payload),
  onStatus: (callback: (payload: { text: string; reset?: boolean }) => void) => {
    const handler = (_event: unknown, payload: { text: string; reset?: boolean }) => callback(payload);
    ipcRenderer.on('bitchord-monochrome:status', handler);
    return () => ipcRenderer.removeListener('bitchord-monochrome:status', handler);
  },
});
