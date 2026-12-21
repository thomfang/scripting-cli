"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.initHttpRouter = initHttpRouter;
const express_1 = __importDefault(require("express"));
const controller_1 = require("./controller");
const chalk_1 = __importDefault(require("chalk"));
const documentation_sync_1 = require("./documentation_sync");
const agent_protocol_1 = require("./agent_protocol");
const agent_broker_1 = require("./agent_broker");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const promises_1 = require("stream/promises");
const getAgentSourceFile = async (req, res) => {
    const { socketId, runId, index } = req.query;
    if (typeof socketId !== 'string' || typeof runId !== 'string' || typeof index !== 'string' || !/^\d{1,4}$/.test(index)) {
        res.status(400).json({ error: { code: 'invalid_request', message: 'Invalid source file request.' } });
        return;
    }
    try {
        const { root, file, signal } = agent_broker_1.agentBroker.sourceFile(socketId, runId, Number(index));
        const directory = await fs_1.default.promises.realpath(path_1.default.dirname(root));
        const expectedPath = path_1.default.join(directory, path_1.default.basename(root), file.path);
        if (await fs_1.default.promises.realpath(path_1.default.join(root, file.path)) !== expectedPath) {
            throw new agent_protocol_1.AgentError('source_changed', `Desktop source path changed: ${file.path}.`);
        }
        const handle = await fs_1.default.promises.open(expectedPath, fs_1.default.constants.O_RDONLY | fs_1.default.constants.O_NOFOLLOW);
        try {
            const stat = await handle.stat();
            agent_broker_1.agentBroker.sourceFile(socketId, runId, Number(index));
            if (!stat.isFile() || stat.size !== file.size) {
                throw new agent_protocol_1.AgentError('source_changed', `Desktop source size changed: ${file.path}.`);
            }
            res.set({ 'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size), 'Cache-Control': 'no-store' });
            if (file.size === 0)
                res.end();
            else
                await (0, promises_1.pipeline)(handle.createReadStream({ autoClose: false, end: file.size - 1 }), res, { signal });
        }
        finally {
            await handle.close();
        }
    }
    catch (error) {
        if (res.headersSent || res.destroyed)
            res.destroy();
        else
            res.status(409).json({ error: (0, agent_protocol_1.failure)(error) });
    }
};
const getFileContent = (req, res) => {
    const { socketId, scriptName, relativePath, } = req.query;
    if (!socketId) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}`));
    }
    if (!scriptName || !relativePath) {
        res.json({
            error: "Missing parameters: scriptName or relativePath."
        });
        return;
    }
    const ctrl = controller_1.Controller.get(socketId);
    if (!ctrl) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}`));
        res.json({
            error: "Socket not found."
        });
        return;
    }
    ctrl.handleGetFileContent({
        scriptName,
        relativePath,
    }, (result) => {
        if (result.error) {
            res.json({
                error: result.error
            });
            return;
        }
        res.json({
            content: result.content
        });
    });
};
const getFileData = (req, res) => {
    const { socketId, scriptName, relativePath, } = req.query;
    if (!socketId) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}`));
    }
    if (!scriptName || !relativePath) {
        res.status(400).json({
            error: "Missing parameters: scriptName or relativePath."
        });
        return;
    }
    const ctrl = controller_1.Controller.get(socketId);
    if (!ctrl) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}`));
        res.status(400).json({
            error: "Socket not found."
        });
        return;
    }
    ctrl.handleGetFilePath({
        scriptName,
        relativePath,
    }, (result) => {
        if (result.error) {
            res.status(500).send(result.error);
            return;
        }
        res.sendFile(result.filePath);
    });
};
const putFileData = (req, res) => {
    const { socketId, scriptName, relativePath, } = req.query;
    if (!scriptName || !relativePath) {
        res.json({
            error: "Missing parameters: scriptName or relativePath."
        });
        return;
    }
    if (!Buffer.isBuffer(req.body)) {
        res.json({
            error: "Missing file data in request body."
        });
        return;
    }
    const ctrl = controller_1.Controller.get(socketId);
    if (!ctrl) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}`));
        res.json({
            error: "Socket not found."
        });
        return;
    }
    ctrl.handlePutFileData({
        scriptName,
        relativePath,
        data: req.body,
    }, (result) => {
        if (result.error) {
            res.json({
                error: result.error
            });
            return;
        }
        res.json({
            success: true,
            preserved: result.preserved
        });
    });
};
const syncScriptFromClient = (req, res) => {
    const params = req.body;
    const socketId = params.socketId;
    const ctrl = controller_1.Controller.get(socketId);
    if (!ctrl) {
        console.log(chalk_1.default.red(`Socket not found: ${socketId}.`));
        res.json({
            error: "Socket not found."
        });
        return;
    }
    ctrl.handleSyncScriptFromClient(params, (result) => {
        if (result.error) {
            res.json({
                error: result.error
            });
            return;
        }
        res.json({
            success: true
        });
    });
};
const syncScriptFromServer = (req, res) => {
    const params = req.body;
    const socketId = params.socketId;
    const ctrl = controller_1.Controller.get(socketId);
    if (!ctrl) {
        res.json({
            error: "Socket not found."
        });
        return;
    }
    ctrl.handleSyncScriptFromServer(params, (result) => {
        if (result.error) {
            res.json({
                error: result.error
            });
            return;
        }
        res.json({
            scriptFiles: result.scriptFiles,
            otherFiles: result.otherFiles
        });
    });
};
function initHttpRouter(app) {
    app.use(express_1.default.json({ limit: '50mb' }));
    app.use(express_1.default.urlencoded({ extended: true }));
    app.get('/developmentWorkspace', (req, res) => {
        const ctrl = typeof req.query.socketId === 'string' ? controller_1.Controller.get(req.query.socketId) : undefined;
        if (!ctrl?.socket?.connected) {
            res.status(409).json({ error: { code: 'disconnected', message: 'Connect to a development server first.' } });
            return;
        }
        res.json({ success: true, ...(0, documentation_sync_1.developmentWorkspace)(ctrl.workspace) });
    });
    app.post('/syncDocumentation', async (req, res) => {
        const ctrl = typeof req.body?.socketId === 'string' ? controller_1.Controller.get(req.body.socketId) : undefined;
        if (!ctrl?.socket?.connected) {
            res.status(409).json({ error: { code: 'disconnected', message: 'The development connection ended.' } });
            return;
        }
        try {
            res.json(await (0, documentation_sync_1.syncDocumentation)(ctrl.workspace, req.body, () => ctrl.socket?.connected === true));
        }
        catch (e) {
            res.status(409).json({ error: (0, agent_protocol_1.failure)(e) });
        }
    });
    app.get("/getFileContent", getFileContent);
    app.get("/getFileData", getFileData);
    app.get('/agentSourceFile', getAgentSourceFile);
    app.post("/putFileData", express_1.default.raw({ type: 'application/octet-stream', limit: '100mb' }), putFileData);
    app.post("/syncScriptFromClient", syncScriptFromClient);
    app.post("/syncScriptFromServer", syncScriptFromServer);
}
