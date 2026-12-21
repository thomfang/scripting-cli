"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Controller = void 0;
const chokidar_1 = __importDefault(require("chokidar"));
const util_1 = require("./util");
const fs_1 = __importDefault(require("fs"));
const node_buffer_1 = require("node:buffer");
const node_events_1 = require("node:events");
const chalk_1 = __importDefault(require("chalk"));
const path_1 = __importDefault(require("path"));
const const_1 = require("./const");
const editors_1 = require("./editors");
const agent_broker_1 = require("./agent_broker");
const skill_sync_1 = require("./skill_sync");
const agent_protocol_1 = require("./agent_protocol");
// The prefix probe keeps large binary assets out of memory. Check the rest
// before decoding so a text header cannot turn binary bytes into U+FFFD.
async function readScriptText(file) {
    if ((0, util_1.isBinaryFile)(file))
        return undefined;
    const bytes = await fs_1.default.promises.readFile(file);
    return !bytes.includes(0) && (0, node_buffer_1.isUtf8)(bytes) ? bytes.toString('utf8') : undefined;
}
// A save or unlink can precede its watcher event, especially with atomic saves.
function fileVersion(file) {
    const stat = fs_1.default.statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && String(stat.ino) + '/' + stat.ctimeNs + '/' + stat.mtimeNs + '/' + stat.size;
}
class Controller {
    workspace = fs_1.default.realpathSync(process.cwd());
    static instances = new Map();
    static create(socket, config) {
        const ctrl = new Controller(socket, config);
        Controller.instances.set(socket.id, ctrl);
        return ctrl;
    }
    static get(socketId) {
        return Controller.instances.get(socketId);
    }
    agentPauses = 0;
    pendingAgentChanges = new Map();
    sendChange(event, data) {
        if (data.scriptName !== this.scriptName)
            return;
        if (this.agentPauses) {
            this.pendingAgentChanges.set(data.filePath, { event, data });
            return;
        }
        this.socket?.emit(event, data);
    }
    skillSync;
    catalog;
    catalogRevision = 0;
    declarations;
    startingWatcher;
    uploads;
    watcher = null;
    scriptName = null;
    socket = null;
    config;
    constructor(socket, config) {
        this.config = config;
        this.socket = socket;
        this.skillSync = new skill_sync_1.SkillSyncController(socket, process.cwd(), config.ignore, async () => {
            if (this.agentPauses)
                throw new Error('A desktop run is active.');
            this.startingWatcher?.abort();
            await this.watcher?.close();
            this.watcher = null;
            this.scriptName = null;
            this.pendingAgentChanges.clear();
            this.uploads = undefined;
        });
        agent_broker_1.agentBroker.register(socket, {
            script: () => this.scriptName,
            skill: () => this.skillSync.selected(),
            skillReady: () => this.skillSync.drain(),
            types: async (files) => {
                const directory = path_1.default.join(process.cwd(), 'dts');
                if (fs_1.default.existsSync(directory) && fs_1.default.lstatSync(directory).isSymbolicLink())
                    throw new Error('Type directory cannot be a symlink.');
                for (const name of Object.keys(files)) {
                    const file = path_1.default.join(directory, name);
                    if (fs_1.default.existsSync(file) && fs_1.default.lstatSync(file).isSymbolicLink())
                        throw new Error('Type file cannot be a symlink.');
                }
                await (0, util_1.writeDtsFiles)(files);
                for (const [name, value] of Object.entries(files))
                    if (fs_1.default.readFileSync(path_1.default.join(directory, name), 'utf8') !== value)
                        throw new Error('Type declarations were not written.');
            },
            switchScript: async (script) => {
                this.startingWatcher?.abort();
                await this.watcher?.close();
                this.watcher = null;
                this.pendingAgentChanges.clear();
                this.scriptName = script;
                this.createWatcher(script, true);
            },
            ignore: () => this.config.ignore,
            pause: () => { this.agentPauses++; this.skillSync.pause(); },
            resume: (snapshot, bindingId, matchesStreamedFile) => {
                this.skillSync.resume(bindingId === this.skillSync.selected()?.bindingId ? snapshot : undefined);
                this.agentPauses = Math.max(0, this.agentPauses - 1);
                if (!this.agentPauses) {
                    for (const { event, data } of this.pendingAgentChanges.values()) {
                        if (snapshot && this.scriptName && (0, agent_protocol_1.isAcknowledgedChange)(process.cwd(), this.scriptName, data.filePath, snapshot))
                            continue;
                        if (matchesStreamedFile?.(data.filePath))
                            continue;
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
        socket.on("openFile", this.handleOpenFile);
        socket.on('disconnect', (reason) => {
            console.log(chalk_1.default.gray(`Client [${socket.id}] disconnected: ${reason}`));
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
        this.catalog = chokidar_1.default.watch((0, util_1.getScriptPath)(), { depth: 0, ignoreInitial: true, followSymlinks: false });
        this.catalog.on('ready', refresh).on('addDir', refresh).on('unlinkDir', refresh)
            .on('error', error => socket.emit('scriptCatalogError', String(error)));
    }
    async sendScriptCatalog() {
        const revision = ++this.catalogRevision;
        try {
            const directories = await fs_1.default.promises.readdir((0, util_1.getScriptPath)(), { withFileTypes: true });
            const names = directories.filter(item => item.isDirectory() && (0, agent_protocol_1.validPackageName)(item.name)
                && item.name !== 'dts' && item.name !== 'node_modules').map(item => item.name).sort();
            // Legacy clients use only the name array, including folders without metadata.
            if (revision === this.catalogRevision)
                this.socket?.emit('serverScripts', names, { version: 1 });
        }
        catch (error) {
            if (revision === this.catalogRevision)
                this.socket?.emit('scriptCatalogError', String(error));
        }
    }
    async syncTypes(data) {
        if (data.reuseTypes === true) {
            if (!this.declarations)
                throw new Error('No type declarations for this connection.');
        }
        else {
            if (typeof data[const_1.globalDtsFileName] !== 'string' || typeof data[const_1.scriptingDtsFileName] !== 'string') {
                throw new Error('Missing type declarations.');
            }
            this.declarations = {
                ...(data.extraDtsFiles ?? {}),
                [const_1.globalDtsFileName]: data[const_1.globalDtsFileName],
                [const_1.scriptingDtsFileName]: data[const_1.scriptingDtsFileName],
            };
        }
        // Other editors can share the workspace. Restore this connection's declarations.
        await (0, util_1.writeDtsFiles)(this.declarations);
    }
    async startWatching(scriptName) {
        this.scriptName = scriptName;
        const watcher = this.createWatcher(scriptName, true);
        const startup = this.startingWatcher = new AbortController();
        try {
            await (0, node_events_1.once)(watcher, 'ready', { signal: startup.signal });
            if (this.watcher !== watcher || !this.socket?.connected)
                throw new Error('Script synchronization stopped.');
            return watcher;
        }
        catch (error) {
            if (this.watcher === watcher) {
                this.watcher = null;
                this.scriptName = null;
                await watcher.close();
            }
            throw error;
        }
        finally {
            if (this.startingWatcher === startup)
                this.startingWatcher = undefined;
        }
    }
    async writeFromApp(file, data) {
        const writing = fs_1.default.promises.writeFile(file, data).then(() => (0, agent_protocol_1.hash)(data));
        this.uploads?.set(file, writing);
        await writing;
    }
    createWatcher(scriptName, ignoreInitial = false) {
        this.uploads = undefined;
        const scriptDir = (0, util_1.getScriptPath)(scriptName);
        this.watcher = chokidar_1.default.watch(scriptDir, {
            ignored: (filePath) => (0, util_1.isIgnoredPath)((0, util_1.getRelativePath)(scriptDir, filePath), this.config.ignore),
            persistent: true,
            ignoreInitial,
        });
        const watcher = this.watcher;
        const updateHandler = async (filePath) => {
            if (watcher !== this.watcher)
                return;
            const relativePath = (0, util_1.getRelativePath)(scriptDir, filePath);
            const uploads = this.uploads;
            const upload = uploads?.get(filePath);
            if (upload && !(upload instanceof Promise))
                upload.edited = true;
            try {
                // A watcher can fire before writeFile finishes. Only suppress the
                // uploaded bytes, never the next event unconditionally.
                if (upload instanceof Promise) {
                    const expected = await upload;
                    const actual = (0, agent_protocol_1.hash)(await fs_1.default.promises.readFile(filePath));
                    if (watcher !== this.watcher || uploads?.get(filePath) !== upload)
                        return;
                    if (actual === expected)
                        return;
                    uploads.delete(filePath);
                }
                const content = await readScriptText(filePath);
                if (watcher !== this.watcher)
                    return;
                console.log(`[${chalk_1.default.bold.blue(scriptName)}] File changed: ${relativePath}`);
                const change = { scriptName, filePath: relativePath };
                if (content === undefined)
                    this.sendChange('otherFileChange', change);
                else
                    this.sendChange('fileChange', { ...change, hash: (0, util_1.md5)(content) });
            }
            catch (error) {
                console.log(chalk_1.default.red(`Error reading file: ${error}`));
            }
        };
        const deleteHandler = (filePath) => {
            if (watcher !== this.watcher)
                return;
            const relativePath = (0, util_1.getRelativePath)(scriptDir, filePath);
            const upload = this.uploads?.get(filePath);
            if (upload instanceof Promise)
                this.uploads?.delete(filePath);
            else if (upload)
                upload.edited = true;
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
            .on('error', error => console.log(chalk_1.default.bgRed(`Watcher error: ${error}`)))
            .on('ready', () => console.log(`[${chalk_1.default.bold.blue(scriptName)}] Watching files for changes`));
        return this.watcher;
    }
    handleSyncScriptFromClient = async (data, ack) => {
        let initialWatcher;
        try {
            if (this.agentPauses) {
                ack({ error: 'A desktop run is active.' });
                return;
            }
            if (!(0, agent_protocol_1.validPackageName)(data.scriptName))
                throw new Error('Invalid script name.');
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
            const scriptDir = (0, util_1.getScriptPath)(data.scriptName);
            if (data.createOnly)
                await fs_1.default.promises.mkdir(scriptDir);
            else
                (0, util_1.ensureDirectoryExistence)(scriptDir);
            if (!this.socket?.connected)
                return;
            initialWatcher = await this.startWatching(data.scriptName);
            this.uploads = new Map();
            for (const file of data.binaryFiles ?? []) {
                if (!(0, agent_protocol_1.safeRelativePath)(file))
                    throw new Error('Invalid binary file path.');
                const target = path_1.default.join(scriptDir, file);
                this.uploads.set(target, { version: fileVersion(target) });
            }
            await Promise.all(Object.entries(data.scriptFiles).map(async ([filename, content]) => {
                if ((0, util_1.isIgnoredPath)(filename, this.config.ignore)) {
                    return;
                }
                const filePath = path_1.default.join(scriptDir, filename);
                (0, util_1.ensureDirectoryExistence)(filePath);
                await this.writeFromApp(filePath, content);
            }));
            console.log(chalk_1.default.green(`${const_1.globalDtsFileName} and ${const_1.scriptingDtsFileName} and other script files saved.`));
            if (this.watcher !== initialWatcher)
                throw new Error('Script synchronization stopped.');
            ack({
                success: true,
            });
            if (this.config.autoOpen) {
                // Open the entry file in the configured editor after a delay
                // to ensure the response is sent. Because the open file command
                // may suspend the response and cause the client to not receive the ack.
                const activeWatcher = this.watcher;
                setTimeout(() => {
                    if (this.watcher !== activeWatcher)
                        return;
                    const entryFilePath = path_1.default.join(scriptDir, "index.tsx");
                    (0, editors_1.openFileInEditor)(entryFilePath, this.config);
                }, 1000);
            }
        }
        catch (e) {
            if (initialWatcher && this.watcher === initialWatcher) {
                this.watcher = null;
                this.scriptName = null;
                this.uploads = undefined;
                await initialWatcher.close();
            }
            console.log(chalk_1.default.red(`Error: ${e}`));
            ack({
                error: `Failed to init and sync script files.\n${e}`,
            });
        }
    };
    handleSyncScriptFromServer = async (data, ack) => {
        let initialWatcher;
        try {
            if (this.agentPauses) {
                ack({ error: 'A desktop run is active.' });
                return;
            }
            if (!(0, agent_protocol_1.validPackageName)(data.scriptName))
                throw new Error('Invalid script name.');
            await this.skillSync.stop();
            if (this.scriptName === data.scriptName) {
                ack({
                    error: `Script ${data.scriptName} is already initialized`,
                });
                return;
            }
            if (this.scriptName != null) {
                console.log(`Received new script [${chalk_1.default.bold.blue(data.scriptName)}], closing previous watcher`);
                this.startingWatcher?.abort();
                await this.watcher?.close();
                this.watcher = null;
                this.scriptName = null;
            }
            await this.syncTypes(data);
            const scriptDir = (0, util_1.getScriptPath)(data.scriptName);
            if (!fs_1.default.existsSync(scriptDir) || !fs_1.default.lstatSync(scriptDir).isDirectory()) {
                ack({
                    error: `Script directory ${scriptDir} does not exist`,
                });
                return;
            }
            const scriptFiles = {};
            const otherFiles = [];
            const readDir = async (dir) => {
                const files = await fs_1.default.promises.readdir(dir, { withFileTypes: true });
                await Promise.all(files.map(async (file) => {
                    const filePath = path_1.default.join(dir, file.name);
                    const relativePath = (0, util_1.getRelativePath)(scriptDir, filePath);
                    // Skip default-ignored (dotfiles, node_modules) and user-configured paths.
                    if ((0, util_1.isIgnoredPath)(relativePath, this.config.ignore)) {
                        return;
                    }
                    // Classify by content: text files sync with hash, others as binary.
                    if (file.isFile()) {
                        const content = await readScriptText(filePath);
                        if (content !== undefined) {
                            scriptFiles[relativePath] = { hash: (0, util_1.md5)(content), content };
                        }
                        else {
                            otherFiles.push(relativePath);
                        }
                    }
                    else if (file.isDirectory()) {
                        await readDir(path_1.default.join(dir, file.name));
                    }
                }));
            };
            if (!this.socket?.connected)
                throw new Error('Client disconnected.');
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
                    if (this.watcher !== activeWatcher)
                        return;
                    const entryFilePath = path_1.default.join(scriptDir, "index.tsx");
                    (0, editors_1.openFileInEditor)(entryFilePath, this.config);
                }, 1000);
            }
        }
        catch (e) {
            if (initialWatcher && this.watcher === initialWatcher) {
                this.watcher = null;
                this.scriptName = null;
                await initialWatcher.close();
            }
            ack({
                error: `Failed to init and pull script files.\n${e}`,
            });
        }
    };
    handleLog = (data) => {
        if (data.scriptName !== this.scriptName) {
            return;
        }
        console.log(`[${chalk_1.default.bold.blue(this.scriptName)}][${data.isError ? chalk_1.default.red("ERROR") : "LOG"}][${new Date().toLocaleTimeString()}] ${data.content}`);
    };
    handleOpenFile = async (data) => {
        if (data.scriptName !== this.scriptName) {
            return;
        }
        const filePath = path_1.default.join((0, util_1.getScriptPath)(this.scriptName), data.relativePath);
        if (this.config.autoOpen && fs_1.default.existsSync(filePath)) {
            (0, editors_1.openFileInEditor)(filePath, this.config);
        }
    };
    handleStopDebugScript = (data, ack) => {
        if (data === this.scriptName) {
            console.log(`[${chalk_1.default.bold.blue(this.scriptName)}] Stop debug script`);
            this.startingWatcher?.abort();
            this.watcher?.close();
            this.watcher = null;
            this.scriptName = null;
            this.uploads = undefined;
            ack(true);
        }
        else {
            ack(false);
        }
    };
    handleGetFileContent = async (data, ack) => {
        if (this.scriptName !== data.scriptName) {
            ack({
                error: `Script ${data.scriptName} is not initialized`,
            });
            return;
        }
        const filePath = path_1.default.join((0, util_1.getScriptPath)(data.scriptName), data.relativePath);
        try {
            const content = await readScriptText(filePath);
            if (content === undefined)
                throw new Error('File is no longer text.');
            ack({
                content,
            });
        }
        catch (e) {
            ack({
                error: `Failed to get file content.\n${e}`,
            });
        }
    };
    handlePutFileData = async (data, ack) => {
        if (this.scriptName !== data.scriptName) {
            ack({
                error: `Script ${data.scriptName} is not initialized`,
            });
            return;
        }
        if ((0, util_1.isIgnoredPath)(data.relativePath, this.config.ignore)) {
            ack({
                error: `Ignored file path: ${data.relativePath}`,
            });
            return;
        }
        const scriptDir = (0, util_1.getScriptPath)(data.scriptName);
        const filePath = path_1.default.join(scriptDir, data.relativePath);
        // Prevent path traversal: the resolved path must stay inside scriptDir.
        const resolved = path_1.default.resolve(filePath);
        if (resolved !== path_1.default.resolve(scriptDir) &&
            !resolved.startsWith(path_1.default.resolve(scriptDir) + path_1.default.sep)) {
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
            (0, util_1.ensureDirectoryExistence)(filePath);
            if (this.uploads)
                await this.writeFromApp(filePath, data.data);
            else
                await fs_1.default.promises.writeFile(filePath, data.data);
            console.log(`[${chalk_1.default.bold.blue(data.scriptName)}] File uploaded: ${data.relativePath}`);
            ack({
                success: true,
            });
        }
        catch (e) {
            console.log(chalk_1.default.red(`Error writing uploaded file: ${e}`));
            ack({
                error: `Failed to write uploaded file.\n${e}`,
            });
        }
    };
    handleGetFilePath = async (data, ack) => {
        if (this.scriptName !== data.scriptName) {
            ack({
                error: `Script ${data.scriptName} is not initialized`,
            });
            return;
        }
        const filePath = path_1.default.join((0, util_1.getScriptPath)(data.scriptName), data.relativePath);
        if (fs_1.default.existsSync(filePath)) {
            ack({
                filePath,
            });
        }
        else {
            ack({
                error: `File ${filePath} does not exist`,
            });
        }
    };
}
exports.Controller = Controller;
