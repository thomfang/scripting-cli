import { FSWatcher } from 'chokidar';
import { Socket } from 'socket.io';
import { ResolvedConfig } from './types';
import { SkillSyncController } from './skill_sync';
interface ScriptSyncRequest {
    scriptName: string;
    'global.d.ts'?: string;
    'scripting.d.ts'?: string;
    extraDtsFiles?: Record<string, string>;
    reuseTypes?: boolean;
}
export declare class Controller {
    readonly workspace: string;
    private static instances;
    static create(socket: Socket, config: ResolvedConfig): Controller;
    static get(socketId: string): Controller | undefined;
    private agentPauses;
    private pendingAgentChanges;
    private sendChange;
    readonly skillSync: SkillSyncController;
    private catalog;
    private catalogRevision;
    private declarations?;
    private startingWatcher?;
    private uploads?;
    watcher: FSWatcher | null;
    scriptName: string | null;
    socket: Socket | null;
    config: ResolvedConfig;
    constructor(socket: Socket, config: ResolvedConfig);
    private sendScriptCatalog;
    private syncTypes;
    private startWatching;
    private writeFromApp;
    createWatcher(scriptName: string, ignoreInitial?: boolean): FSWatcher;
    handleSyncScriptFromClient: (data: ScriptSyncRequest & {
        createOnly?: boolean;
        binaryFiles?: string[];
        scriptFiles: Record<string, string>;
    }, ack: (result: {
        error?: string;
        success?: boolean;
    }) => void) => Promise<void>;
    handleSyncScriptFromServer: (data: ScriptSyncRequest & {
        watchBeforeRead?: boolean;
    }, ack: (result: {
        error?: string;
        scriptFiles?: Record<string, {
            hash: string;
            content: string;
        }>;
        otherFiles?: string[];
    }) => void) => Promise<void>;
    handleLog: (data: {
        scriptName: string;
        content: string;
        isError: boolean;
    }) => void;
    handleOpenFile: (data: {
        scriptName: string;
        relativePath: string;
    }) => Promise<void>;
    handleStopDebugScript: (data: string, ack: (result: boolean) => void) => void;
    handleGetFileContent: (data: {
        scriptName: string;
        relativePath: string;
    }, ack: (result: {
        error?: string;
        content?: string;
    }) => void) => Promise<void>;
    handlePutFileData: (data: {
        scriptName: string;
        relativePath: string;
        data: Buffer;
    }, ack: (result: {
        error?: string;
        preserved?: boolean;
        success?: boolean;
    }) => void) => Promise<void>;
    handleGetFilePath: (data: {
        scriptName: string;
        relativePath: string;
    }, ack: (result: {
        error?: string;
        filePath?: string;
    }) => void) => Promise<void>;
}
export {};
