export interface FSWatcher {
  on(event: string, listener: (...args: any[]) => void): this;
  close(): Promise<void>;
}

export function watch(): FSWatcher {
  const watcher: FSWatcher = {
    on() {
      return watcher;
    },
    async close() {},
  };
  return watcher;
}

export default { watch };
