import { TdmsService } from './tdms.service';

describe('TdmsService scan progress', () => {
  it('retains active scan progress so a newly opened page can restore it', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'tdms');
    let publish: ((progress: TdmsProgress|string) => void) | undefined;
    const bridge = {
      onProgress: (callback: (progress: TdmsProgress|string) => void) => {
        publish = callback;
        return () => undefined;
      },
    } as unknown as TdmsApi;
    Object.defineProperty(window, 'tdms', { configurable: true, value: bridge });
    try {
      const service = new TdmsService();
      const event: TdmsProgress = {
        phase: 'scanning', current: 4, total: 10, percent: 36, message: 'Scanning files · 4 of 10',
      };
      publish?.(event);
      expect(service.scanProgress()).toEqual(event);

      let restored: TdmsProgress|string|null = null;
      const unsubscribe = service.progress(value => restored = value);
      expect(restored).toEqual(event);
      unsubscribe();
    } finally {
      if (original) Object.defineProperty(window, 'tdms', original);
      else delete (window as Partial<Window>).tdms;
    }
  });
});

describe('TdmsService selected folders', () => {
  it('keeps the saved folder list available when a route is recreated', () => {
    const service = new TdmsService();
    const folders: TdmsFolder[] = [{
      id: 7, path: 'C:/Assessment Results', category: 'Assessment Results',
      monitoring_enabled: 1, include_subfolders: 1, last_scanned_at: '2026-12-13T00:00:00.000Z',
    }];
    service.selectedFolders.set(folders);
    expect(service.cachedFolders()).toEqual(folders);
  });
});
