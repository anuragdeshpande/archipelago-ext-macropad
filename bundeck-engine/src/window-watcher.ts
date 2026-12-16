import { EventEmitter } from 'node:events';

export interface AutoSwitchRule {
  appName: string;
  profileId: string;
}

class HeadlessWindowWatcherStub extends EventEmitter {
  isActive(): boolean {
    return false;
  }
  startWatching(_rules: AutoSwitchRule[]): void {}
  updateRules(_rules: AutoSwitchRule[]): void {}
  setCurrentProfile(_profileId: string): void {}
  stopWatching(): void {}
}

export const windowWatcher = new HeadlessWindowWatcherStub();
