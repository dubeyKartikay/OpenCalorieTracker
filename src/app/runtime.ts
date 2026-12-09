import type { RemotePackManager } from '../catalog';
import type { AppController } from './controller';

export interface AppRuntime {
  controller: AppController;
  remotePacks: RemotePackManager;
  importPackFromFile(uri: string): Promise<void>;
  importSampleCustomPack(): Promise<void>;
  uninstallPack(packId: string): Promise<void>;
  readTextFile(uri: string): Promise<string>;
  saveBackup(contents: string, filename?: string): Promise<string>;
  shareBackup?(contents: string, filename: string, savedPath?: string): Promise<string | null>;
  clearSandboxExports?(): Promise<void>;
  notices: string[];
}
