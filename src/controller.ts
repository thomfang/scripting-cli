
import chokidar, { FSWatcher } from 'chokidar';
import { Socket } from 'socket.io';
import { ensureDirectoryExistence, getRelativePath, getScriptPath, isBinaryFile, isIgnoredPath, md5, writeDtsFiles } from './util';
import fs from 'fs';
import { isUtf8 } from 'node:buffer';
import { once } from 'node:events';
import chalk from 'chalk';
import path from 'path';
import { globalDtsFileName, scriptingDtsFileName } from './const';
import { openFileInEditor } from './editors';
import { ResolvedConfig } from './types';
import { agentBroker } from './agent_broker';
import { SkillSyncController } from './skill_sync';
import { hash, isAcknowledgedChange, safeRelativePath, validPackageName } from './agent_protocol';

interface ScriptSyncRequest {
  scriptName: string;
  'global.d.ts'?: string;
  'scripting.d.ts'?: string;
  extraDtsFiles?: Record<string, string>;
  reuseTypes?: boolean;
}

// The prefix probe keeps large binary assets out of memory. Check the rest
// before decoding so a text header cannot turn binary bytes into U+FFFD.
async function readScriptText(file: string): Promise<string | undefined> {
  if (isBinaryFile(file)) return undefined;
  const bytes = await fs.promises.readFile(file);
  return !bytes.includes(0) && isUtf8(bytes) ? bytes.toString('utf8') : undefined;
}

// A save or unlink can precede its watcher event, especially with atomic saves.
function fileVersion(file: string) {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && String(stat.ino) + '/' + stat.ctimeNs + '/' + stat.mtimeNs + '/' + stat.size;
}

type PendingUpload = { version: string | undefined; edited?: boolean };

export class Controller {

  readonly workspace = fs.realpathSync(process.cwd());

  private static instances: Map<string, Controller> = new Map();

  static create(socket: Socket, config: ResolvedConfig) {
    const ctrl = new Controller(socket, config);
    Controller.instances.set(socket.id, ctrl);
    return ctrl;
  }

  static get(socketId: string) {
    return Controller.instances.get(socketId);
  }

  private agentPauses = 0;
  private pendingAgentChanges = new Map<string, { event: string; data: any }>();
  private sendChange(event: string, data: any) {
    if (data.scriptName !== this.scriptName) return;
    if (this.agentPauses) { this.pendingAgentChanges.set(data.filePath, { event, data }); return; }
    this.socket?.emit(event, data);
  }

  readonly skillSync: SkillSyncController;
  private catalog: FSWatcher;
  private catalogRevision = 0;
  private declarations?: Record<string, string>;
  private startingWatcher?: AbortController;
  private uploads?: Map<string, PendingUpload | Promise<string>>;
  watcher: FSWatcher | null = null;
  scriptName: string | null = null;
  socket: Socket | null = null;
  config: ResolvedConfig;

  constructor(socket: Socket, config: ResolvedConfig) {
    this.config = config;
    this.socket = socket;
    this.skillSync = new SkillSyncController(socket, process.cwd(), config.ignore, async () => {
      if (this.agentPauses) throw new Error('A desktop run is active.');
      this.startingWatcher?.abort();
      await this.watcher?.close(); this.watcher = null; this.scriptName = null; this.pendingAgentChanges.clear();
      this.uploads = undefined;
    });

    agentBroker.register(socket, {
      script: () => this.scriptName,
      skill: () => this.skillSync.selected(),
      skillReady: () => this.skillSync.drain(),
      types: async files => {
        const directory=path.join(process.cwd(),'dts');
        if(fs.existsSync(directory)&&fs.lstatSync(directory).isSymbolicLink())throw new Error('Type directory cannot be a symlink.');
        for(const name of Object.keys(files)){const file=path.join(directory,name);if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw new Error('Type file cannot be a symlink.');}
        await writeDtsFiles(files);
        for(const [name,value] of Object.entries(files))if(fs.readFileSync(path.join(directory,name),'utf8')!==value)throw new Error('Type declarations were not written.');
      },
      switchScript: async script => {
        this.startingWatcher?.abort();
        await this.watcher?.close();this.watcher=null;this.pendingAgentChanges.clear();
        this.scriptName=script;this.createWatcher(script,true);
      },
      ignore: () => this.config.ignore,
      pause: () => { this.agentPauses++; this.skillSync.pause(); },
      resume: (snapshot, bindingId, matchesStreamedFile) => {
        this.skillSync.resume(bindingId === this.skillSync.selected()?.bindingId ? snapshot : undefined);
        this.agentPauses = Math.max(0, this.agentPauses - 1);
        if (!this.agentPauses) {
          for (const { event, data } of this.pendingAgentChanges.values()) {
            if (snapshot && this.scriptName && isAcknowledgedChange(process.cwd(),this.scriptName,data.filePath,snapshot)) continue;
            if (matchesStreamedFile?.(data.filePath)) continue;
            this.socket?.emit(event, data);
          }
          this.pendingAgentChanges.clear();
        }
      },
    });
    socket.emit("socketId", socket.id);

    // socket.on('syncScriptFromClient', this.handleSyncScriptFromClient);

    // socket.on("syncScriptFromServer", this.handleSyncScriptFromClient);

    // socket.on("getFileContent", this.handleGetFileContent);

    socket.on('stopDebugScript', this.handleStopDebugScript);

    socket.on("log", this.handleLog);

    socket.on("openFile", this.handleOpenFile)

    socket.on('disconnect', (reason) => {
      console.log(chalk.gray(`Client [${socket.id}] disconnected: ${reason}`));
      this.startingWatcher?.abort();
      this.watcher?.close();
      void this.skillSync.close();
      void this.catalog.close();
      this.watcher = null;
      this.scriptName = null;
      Controller.instances.delete(socket.id);
      socket.removeAllListeners();
    });

    const refresh = () => void this.sendScriptCatalog();
    socket.on('refreshServerScripts', refresh);
    this.catalog = chokidar.watch(getScriptPath(), { depth: 0, ignoreInitial: true, followSymlinks: false });
    this.catalog.on('ready', refresh).on('addDir', refresh).on('unlinkDir', refresh)
      .on('error', error => socket.emit('scriptCatalogError', String(error)));
  }

  private async sendScriptCatalog() {
    const revision = ++this.catalogRevision;
    try {
      const directories = await fs.promises.readdir(getScriptPath(), { withFileTypes: true });
      const names = directories.filter(item => item.isDirectory() && validPackageName(item.name)
        && item.name !== 'dts' && item.name !== 'node_modules').map(item => item.name).sort();
      // Legacy clients use only the name array, including folders without metadata.
      if (revision === this.catalogRevision) this.socket?.emit('serverScripts', names, { version: 1 });
    } catch (error) {
      if (revision === this.catalogRevision) this.socket?.emit('scriptCatalogError', String(error));
    }
  }

  private async syncTypes(data: ScriptSyncRequest) {
    if (data.reuseTypes === true) {
      if (!this.declarations) throw new Error('No type declarations for this connection.');
    } else {
      if (typeof data[globalDtsFileName] !== 'string' || typeof data[scriptingDtsFileName] !== 'string') {
        throw new Error('Missing type declarations.');
      }
      this.declarations = {
        ...(data.extraDtsFiles ?? {}),
        [globalDtsFileName]: data[globalDtsFileName],
        [scriptingDtsFileName]: data[scriptingDtsFileName],
      };
    }
    // Other editors can share the workspace. Restore this connection's declarations.
    await writeDtsFiles(this.declarations);
  }

  private async startWatching(scriptName: string) {
    this.scriptName = scriptName;
    const watcher = this.createWatcher(scriptName, true);
    const startup = this.startingWatcher = new AbortController();
    try {
      await once(watcher, 'ready', { signal: startup.signal });
      if (this.watcher !== watcher || !this.socket?.connected) throw new Error('Script synchronization stopped.');
      return watcher;
    } catch (error) {
      if (this.watcher === watcher) {
        this.watcher = null;
        this.scriptName = null;
        await watcher.close();
      }
      throw error;
    } finally {
      if (this.startingWatcher === startup) this.startingWatcher = undefined;
    }
  }

  private async writeFromApp(file: string, data: string | Buffer) {
    const writing = fs.promises.writeFile(file, data).then(() => hash(data));
    this.uploads?.set(file, writing);
    await writing;
  }

  createWatcher(scriptName: string, ignoreInitial = false) {
    this.uploads = undefined;
    const scriptDir = getScriptPath(scriptName)
    this.watcher = chokidar.watch(scriptDir, {
      ignored: (filePath: string) =>
        isIgnoredPath(getRelativePath(scriptDir, filePath), this.config.ignore),
      persistent: true,
      ignoreInitial,
    });

    const watcher = this.watcher;
    const updateHandler = async (filePath: string) => {
      if (watcher !== this.watcher) return;
      const relativePath = getRelativePath(scriptDir, filePath);
      const uploads = this.uploads;
      const upload = uploads?.get(filePath);
      if (upload && !(upload instanceof Promise)) upload.edited = true;
      try {
        // A watcher can fire before writeFile finishes. Only suppress the
        // uploaded bytes, never the next event unconditionally.
        if (upload instanceof Promise) {
          const expected = await upload;
          const actual = hash(await fs.promises.readFile(filePath));
          if (watcher !== this.watcher || uploads?.get(filePath) !== upload) return;
          if (actual === expected) return;
          uploads.delete(filePath);
        }
        const content = await readScriptText(filePath);
        if (watcher !== this.watcher) return;
        console.log(`[${chalk.bold.blue(scriptName)}] File changed: ${relativePath}`);
        const change = { scriptName, filePath: relativePath };
        if (content === undefined) this.sendChange('otherFileChange', change);
        else this.sendChange('fileChange', { ...change, hash: md5(content) });
      } catch (error) {
        console.log(chalk.red(`Error reading file: ${error}`));
      }
    };

    const deleteHandler = (filePath: string) => {
      if (watcher !== this.watcher) return;
      const relativePath = getRelativePath(scriptDir, filePath);
      const upload = this.uploads?.get(filePath);
      if (upload instanceof Promise) this.uploads?.delete(filePath);
      else if (upload) upload.edited = true;
      this.sendChange('deleteFile', {
        scriptName,
        filePath: relativePath,
      });
    };

    this.watcher
      .on('add', updateHandler)
      .on('change', updateHandler)
      .on('unlink', deleteHandler)
      .on('unlinkDir', deleteHandler)
      .on('error', error => console.log(chalk.bgRed(`Watcher error: ${error}`)))
      .on('ready', () => console.log(`[${chalk.bold.blue(scriptName)}] Watching files for changes`));
    return this.watcher;
  }

  handleSyncScriptFromClient = async (data: ScriptSyncRequest & {
    createOnly?: boolean,
    binaryFiles?: string[],
    scriptFiles: Record<string, string>
  }, ack: (result: {
    error?: string
    success?: boolean
  }) => void) => {
    let initialWatcher: FSWatcher | undefined;
    try {
      if (this.agentPauses) { ack({ error: 'A desktop run is active.' }); return; }
      if (!validPackageName(data.scriptName)) throw new Error('Invalid script name.');
      await this.skillSync.stop();
      if (data.scriptName === this.scriptName) {
        ack({
          error: `Script [${data.scriptName}] is already initialized`,
        });
        return;
      }

      if (this.scriptName != null) {
        console.log(`Received new script, closing previous watcher`);
        this.startingWatcher?.abort();
        await this.watcher?.close();
        this.watcher = null;
        this.scriptName = null;
      }

      await this.syncTypes(data);

      const scriptDir = getScriptPath(data.scriptName);
      if (data.createOnly) await fs.promises.mkdir(scriptDir);
      else ensureDirectoryExistence(scriptDir);
      if (!this.socket?.connected) return;
      initialWatcher = await this.startWatching(data.scriptName);
      this.uploads = new Map();
      for (const file of data.binaryFiles ?? []) {
        if (!safeRelativePath(file)) throw new Error('Invalid binary file path.');
        const target = path.join(scriptDir, file);
        this.uploads.set(target, { version: fileVersion(target) });
      }
      await Promise.all(
        Object.entries(data.scriptFiles).map(async ([filename, content]) => {
          if (isIgnoredPath(filename, this.config.ignore)) {
            return;
          }
          const filePath = path.join(scriptDir, filename);
          ensureDirectoryExistence(filePath);
          await this.writeFromApp(filePath, content);
        })
      );

      console.log(chalk.green(`${globalDtsFileName} and ${scriptingDtsFileName} and other script files saved.`));

      if (this.watcher !== initialWatcher) throw new Error('Script synchronization stopped.');

      ack({
        success: true,
      });

      if (this.config.autoOpen) {

        // Open the entry file in the configured editor after a delay
        // to ensure the response is sent. Because the open file command
        // may suspend the response and cause the client to not receive the ack.
        const activeWatcher = this.watcher;
        setTimeout(() => {
          if (this.watcher !== activeWatcher) return;
          const entryFilePath = path.join(scriptDir, "index.tsx")
          openFileInEditor(entryFilePath, this.config);
        }, 1000);
      }

    } catch (e) {
      if (initialWatcher && this.watcher === initialWatcher) {
        this.watcher = null;
        this.scriptName = null;
        this.uploads = undefined;
        await initialWatcher.close();
      }
      console.log(chalk.red(`Error: ${e}`));
      ack({
        error: `Failed to init and sync script files.\n${e}`,
      })
    }

  }

  handleSyncScriptFromServer = async (data: ScriptSyncRequest & {
    watchBeforeRead?: boolean,
  }, ack: (result: {
    error?: string,
    scriptFiles?: Record<string, {
      hash: string
      content: string
    }>
    otherFiles?: string[]
  }) => void) => {
    let initialWatcher: FSWatcher | undefined;
    try {
      if (this.agentPauses) { ack({ error: 'A desktop run is active.' }); return; }
      if (!validPackageName(data.scriptName)) throw new Error('Invalid script name.');
      await this.skillSync.stop();
      if (this.scriptName === data.scriptName) {
        ack({
          error: `Script ${data.scriptName} is already initialized`,
        });
        return;
      }
      if (this.scriptName != null) {
        console.log(`Received new script [${chalk.bold.blue(data.scriptName)}], closing previous watcher`);
        this.startingWatcher?.abort();
        await this.watcher?.close();
        this.watcher = null;
        this.scriptName = null;
      }

      await this.syncTypes(data);

      const scriptDir = getScriptPath(data.scriptName);

      if (!fs.existsSync(scriptDir) || !fs.lstatSync(scriptDir).isDirectory()) {
        ack({
          error: `Script directory ${scriptDir} does not exist`,
        });
        return;
      }

      const scriptFiles: Record<string, {
        hash: string
        content: string
      }> = {};

      const otherFiles: string[] = [];

      const readDir = async (dir: string) => {
        const files = await fs.promises.readdir(dir, { withFileTypes: true });
        await Promise.all(
          files.map(async (file) => {
            const filePath = path.join(dir, file.name);
            const relativePath = getRelativePath(scriptDir, filePath);

            // Skip default-ignored (dotfiles, node_modules) and user-configured paths.
            if (isIgnoredPath(relativePath, this.config.ignore)) {
              return;
            }

            // Classify by content: text files sync with hash, others as binary.
            if (file.isFile()) {
              const content = await readScriptText(filePath);
              if (content !== undefined) {
                scriptFiles[relativePath] = { hash: md5(content), content };
              } else {
                otherFiles.push(relativePath);
              }
            } else if (file.isDirectory()) {
              await readDir(path.join(dir, file.name));
            }
          })
        );
      };

      if (!this.socket?.connected) throw new Error('Client disconnected.');
      initialWatcher = await this.startWatching(data.scriptName);
      await readDir(scriptDir);
      if (!this.socket?.connected || this.watcher !== initialWatcher) {
        throw new Error('Script synchronization stopped.');
      }
      this.scriptName = data.scriptName;

      ack({
        scriptFiles,
        otherFiles: otherFiles.length > 0 ? otherFiles : undefined,
      });

      if (this.config.autoOpen) {
        // Open the entry file in the configured editor after a delay
        // to ensure the response is sent. Because the open file command
        // may suspend the response and cause the client to not receive the ack.
        const activeWatcher = this.watcher;
        setTimeout(() => {
          if (this.watcher !== activeWatcher) return;
          const entryFilePath = path.join(scriptDir, "index.tsx")
          openFileInEditor(entryFilePath, this.config);
        }, 1000);
      }
    } catch (e) {
      if (initialWatcher && this.watcher === initialWatcher) {
        this.watcher = null;
        this.scriptName = null;
        await initialWatcher.close();
      }
      ack({
        error: `Failed to init and pull script files.\n${e}`,
      });
    }
  }

  handleLog = (data: {
    scriptName: string
    content: string
    isError: boolean
  }) => {
    if (data.scriptName !== this.scriptName) {
      return;
    }
    console.log(`[${chalk.bold.blue(this.scriptName)}][${data.isError ? chalk.red("ERROR") : "LOG"
      }][${new Date().toLocaleTimeString()}] ${data.content}`);
  }

  handleOpenFile = async (data: {
    scriptName: string
    relativePath: string
  }) => {
    if (data.scriptName !== this.scriptName) {
      return;
    }

    const filePath = path.join(getScriptPath(this.scriptName), data.relativePath)

    if (this.config.autoOpen && fs.existsSync(filePath)) {
      openFileInEditor(filePath, this.config)
    }

  }

  handleStopDebugScript = (data: string, ack: (result: boolean) => void) => {
    if (data === this.scriptName) {
      console.log(`[${chalk.bold.blue(this.scriptName)}] Stop debug script`);
      this.startingWatcher?.abort();
      this.watcher?.close();
      this.watcher = null;
      this.scriptName = null;
      this.uploads = undefined;
      ack(true);
    } else {
      ack(false);
    }
  }

  handleGetFileContent = async (data: {
    scriptName: string,
    relativePath: string
  }, ack: (result: {
    error?: string,
    content?: string
  }) => void) => {
    if (this.scriptName !== data.scriptName) {
      ack({
        error: `Script ${data.scriptName} is not initialized`,
      });
      return;
    }

    const filePath = path.join(getScriptPath(data.scriptName), data.relativePath);
    try {
      const content = await readScriptText(filePath);
      if (content === undefined) throw new Error('File is no longer text.');
      ack({
        content,
      });
    } catch (e) {
      ack({
        error: `Failed to get file content.\n${e}`,
      });
    }
  }

  handlePutFileData = async (data: {
    scriptName: string,
    relativePath: string,
    data: Buffer
  }, ack: (result: {
    error?: string,
    preserved?: boolean,
    success?: boolean
  }) => void) => {
    if (this.scriptName !== data.scriptName) {
      ack({
        error: `Script ${data.scriptName} is not initialized`,
      });
      return;
    }

    if (isIgnoredPath(data.relativePath, this.config.ignore)) {
      ack({
        error: `Ignored file path: ${data.relativePath}`,
      });
      return;
    }

    const scriptDir = getScriptPath(data.scriptName);
    const filePath = path.join(scriptDir, data.relativePath);

    // Prevent path traversal: the resolved path must stay inside scriptDir.
    const resolved = path.resolve(filePath);
    if (resolved !== path.resolve(scriptDir) &&
      !resolved.startsWith(path.resolve(scriptDir) + path.sep)) {
      ack({
        error: `Invalid file path: ${data.relativePath}`,
      });
      return;
    }

    try {
      // A user edited or deleted this file while earlier uploads were in flight.
      const pending = this.uploads?.get(filePath);
      if (pending && !(pending instanceof Promise) &&
          (pending.edited || pending.version !== fileVersion(filePath))) {
        this.uploads?.delete(filePath);
        ack({ success: true, preserved: true });
        return;
      }
      ensureDirectoryExistence(filePath);
      if (this.uploads) await this.writeFromApp(filePath, data.data);
      else await fs.promises.writeFile(filePath, data.data);
      console.log(
        `[${chalk.bold.blue(data.scriptName)}] File uploaded: ${data.relativePath}`
      );
      ack({
        success: true,
      });
    } catch (e) {
      console.log(chalk.red(`Error writing uploaded file: ${e}`));
      ack({
        error: `Failed to write uploaded file.\n${e}`,
      });
    }
  }

  handleGetFilePath = async (data: {
    scriptName: string,
    relativePath: string
  }, ack: (result: {
    error?: string,
    filePath?: string
  }) => void) => {
    if (this.scriptName !== data.scriptName) {
      ack({
        error: `Script ${data.scriptName} is not initialized`,
      });
      return;
    }

    const filePath = path.join(getScriptPath(data.scriptName), data.relativePath);
    if (fs.existsSync(filePath)) {
      ack({
        filePath,
      });
    } else {
      ack({
        error: `File ${filePath} does not exist`,
      });
    }
  }
}
