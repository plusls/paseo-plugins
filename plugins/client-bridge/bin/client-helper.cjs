"use strict";
// Paseo client helper：在桌面客户端所在机器上运行，把 daemon 的 tunnel 请求
// 连接到本机的 tcp/pipe/unix 目标（本轮用于 ssh-agent），并管理自己的
// start/status/stop/restart 生命周期；background 动作供启动脚本拉起脱离控制台的
// start 子进程。只监听 127.0.0.1，使用 ready.json 里的随机 token 鉴权，并用挑战应答向命令行动作
// 证明自己持有 token；不执行命令，不提供关闭接口。
//
// 本文件用 tsconfig.helper.json 编译成 CommonJS 并改名为 client-helper.cjs。
// 平台启动脚本只负责下载和运行 client-helper.cjs，不重复这里的逻辑。
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const node_child_process_1 = require("node:child_process");
const crypto = __importStar(require("node:crypto"));
const fs = __importStar(require("node:fs"));
const http = __importStar(require("node:http"));
const net = __importStar(require("node:net"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
// 与 shared/link.ts 的 HELPER_PROTOCOL_VERSION 保持一致；helper 单独编译，测试会校验两者相等。
const HELPER_VERSION = 4;
// 版本 4 起 /health 支持挑战应答（见 checkHealth）；更早的 helper 写的 ready.json 只能沿用旧判断。
const PROOF_VERSION = 4;
const CHALLENGE_HEADER = "x-paseo-helper-challenge";
const CHALLENGE_BYTES = 16;
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{22}$/;
// 启动锁从创建到写入 pid 只隔一次写入；读不出 pid 的锁超过这个时间就当残留锁清理。
const LOCK_INIT_GRACE_MS = 5_000;
const BODY_LIMIT = 16 * 1024;
const TARGET_CONNECT_TIMEOUT_MS = 5_000;
const DAEMON_CONNECT_TIMEOUT_MS = 5_000;
const ACK_TIMEOUT_MS = 2_000;
const HEALTH_TIMEOUT_MS = 1_500;
const STOP_TIMEOUT_MS = 5_000;
const KILL_TIMEOUT_MS = 2_000;
// background 只负责拉起子进程并确认它在跑；启动本身失败时子进程会很快退出，
// 所以 10 秒足够覆盖正常启动，又不至于让脚本卡太久。
const BACKGROUND_WAIT_MS = 10_000;
const BACKGROUND_POLL_MS = 150;
const TOKEN_BYTES = 32;
const HELPER_ID_BYTES = 16;
// helper 确认 ack 和目标都还活着之后写给 daemon 的 1 字节；daemon 收到它才认为握手完成。
const DAEMON_CONFIRM_BYTE = 0x01;
const SOCKS5_VERSION = 0x05;
const SOCKS5_AUTH_NONE = 0x00;
const SOCKS5_CMD_CONNECT = 0x01;
const SOCKS5_ATYP_IPV4 = 0x01;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HELPER_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;
// 进程退出时集中销毁；HTTP 连接和 tunnel 两端都登记在这里。
const openSockets = new Set();
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function errorCode(error) {
    return isRecord(error) && typeof error.code === "string" ? error.code : null;
}
function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
function expandHomeDir(input) {
    // 与 Paseo 的 resolvePaseoHome 保持一致
    if (input.startsWith("~/"))
        return path.join(os.homedir(), input.slice(2));
    if (input === "~")
        return os.homedir();
    return input;
}
function resolvePaseoHome(env) {
    // 与 Paseo 的 resolvePaseoHome 保持一致
    return path.resolve(expandHomeDir(env.PASEO_HOME ?? "~/.paseo"));
}
function resolveHelperPaths(env) {
    const paseoHome = resolvePaseoHome(env);
    const helperHome = path.join(paseoHome, "client-helper");
    const readyDir = path.join(helperHome, "ready");
    return {
        paseoHome,
        helperHome,
        idFile: path.join(helperHome, "id"),
        readyDir,
        readyFile: path.join(readyDir, "ready.json"),
    };
}
function ensurePrivateDir(dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        fs.chmodSync(dir, 0o700);
    }
    catch {
        // Windows 上 chmod 基本无效，忽略即可
    }
}
/**
 * helperId 是同一 Paseo home 下稳定的随机标识，首次启动时生成，之后一直复用。
 * 它不含用户信息；多个插件客户端用同一个 ID 在 daemon 上认出同一个 helper。
 */
function readHelperId(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, "utf8").trim();
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return null;
        throw error;
    }
    if (!HELPER_ID_PATTERN.test(raw)) {
        throw new Error(`${file} 内容不是有效的 helper id`);
    }
    return raw;
}
function loadOrCreateHelperId(paths) {
    const existing = readHelperId(paths.idFile);
    if (existing)
        return existing;
    const id = crypto.randomBytes(HELPER_ID_BYTES).toString("base64url");
    // 先写临时文件再 rename，避免进程在写 id 的瞬间退出后留下半截内容。
    // 创建过程在 start.lock 里，正常不会有第二个实例同时写。
    const tempFile = `${paths.idFile}.tmp`;
    try {
        fs.writeFileSync(tempFile, id, { mode: 0o600 });
        fs.renameSync(tempFile, paths.idFile);
    }
    catch (error) {
        try {
            fs.rmSync(tempFile, { force: true });
        }
        catch {
            // 忽略清理失败
        }
        throw error;
    }
    try {
        fs.chmodSync(paths.idFile, 0o600);
    }
    catch {
        // Windows 上忽略
    }
    return id;
}
function readLockPid(file) {
    let raw;
    try {
        raw = fs.readFileSync(file, "utf8").trim();
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return null;
        throw error;
    }
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
}
/** 用 wx 独占创建启动锁；文件已存在时返回 false，由调用方判断是不是残留锁。 */
function tryCreateStartLock(file) {
    let fd;
    try {
        fd = fs.openSync(file, "wx", 0o600);
    }
    catch (error) {
        if (errorCode(error) === "EEXIST")
            return false;
        throw error;
    }
    try {
        fs.writeFileSync(fd, String(process.pid));
    }
    catch (error) {
        fs.closeSync(fd);
        try {
            fs.unlinkSync(file);
        }
        catch {
            // 清理失败只影响下一次启动，交给残留锁逻辑处理
        }
        throw error;
    }
    fs.closeSync(fd);
    return true;
}
function releaseStartLock(file) {
    try {
        // 锁可能已经因为异常被别的实例替换，只删除仍属于当前进程的那份。
        if (readLockPid(file) !== process.pid)
            return;
        fs.unlinkSync(file);
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
    }
}
/**
 * tryCreateStartLock 先建空文件再写 pid。读不出 pid 的锁只可能是另一个进程正在这两步之间，
 * 或者它在写 pid 前就异常退出了；刚改过的按前者处理，超过 LOCK_INIT_GRACE_MS 的按残留锁清理。
 * 没有这一层时，两个同时启动的进程都可能把对方刚建好的空锁当成残留锁删掉，然后各起一个 helper。
 */
function isLockBeingCreated(file) {
    try {
        return Date.now() - fs.statSync(file).mtimeMs < LOCK_INIT_GRACE_MS;
    }
    catch (error) {
        if (errorCode(error) === "ENOENT")
            return false;
        throw error;
    }
}
/**
 * 启动锁只覆盖“检查旧实例到写出 ready”这段窗口。正常运行时锁已经释放，
 * 所以后启动的进程仍会通过 /health 得到 already running，而不是被锁挡住。
 */
function acquireStartLock(paths) {
    const file = path.join(paths.readyDir, "start.lock");
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (tryCreateStartLock(file))
            return () => releaseStartLock(file);
        const pid = readLockPid(file);
        if (pid !== null && pid !== process.pid && isProcessAlive(pid)) {
            throw new Error(`另一个 client-helper 正在启动（pid ${pid}），请稍后再试`);
        }
        if (pid === null && isLockBeingCreated(file)) {
            throw new Error("另一个 client-helper 正在启动（锁文件还没有写入 pid），请稍后再试");
        }
        try {
            fs.unlinkSync(file);
        }
        catch (error) {
            if (errorCode(error) !== "ENOENT")
                throw error;
        }
    }
    throw new Error(`无法取得启动锁：${file}`);
}
function normalizeLinkTarget(value) {
    let target = value;
    if (target.startsWith("\\\\?\\UNC\\"))
        target = `\\\\${target.slice(8)}`;
    else if (target.startsWith("\\\\?\\"))
        target = target.slice(4);
    return path.resolve(target);
}
function samePath(a, b) {
    const left = normalizeLinkTarget(a);
    const right = normalizeLinkTarget(b);
    return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}
/**
 * 在 desktop-attachments 下放一个窄目录链接，只把 ready 目录暴露给插件：
 * - Windows 用 junction，创建目录链接不需要 SeCreateSymbolicLinkPrivilege；
 * - macOS/Linux 用普通目录符号链接。
 * 已存在的链接必须指向 ready 目录，否则报错退出，绝不自动删除未知文件。
 */
function ensureReadyLink(paseoHome, readyDir) {
    const attachmentsDir = path.join(paseoHome, "desktop-attachments");
    fs.mkdirSync(attachmentsDir, { recursive: true });
    const linkPath = path.join(attachmentsDir, "client-helper");
    let stat = null;
    try {
        stat = fs.lstatSync(linkPath);
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
    }
    if (stat) {
        if (!stat.isSymbolicLink()) {
            throw new Error(`${linkPath} 已存在且不是符号链接，helper 不会自动删除它；请确认后手动移走`);
        }
        const actual = fs.readlinkSync(linkPath);
        if (!samePath(actual, readyDir)) {
            throw new Error(`${linkPath} 指向 ${actual}，不是 ${readyDir}；helper 不会自动覆盖，请确认后手动处理`);
        }
        return;
    }
    fs.symlinkSync(readyDir, linkPath, process.platform === "win32" ? "junction" : "dir");
}
function resolveSshAgentTarget() {
    const socketPath = process.env.SSH_AUTH_SOCK;
    if (typeof socketPath === "string" && socketPath.length > 0) {
        return { kind: "unix", path: socketPath };
    }
    if (process.platform === "win32") {
        return { kind: "pipe", path: "\\\\.\\pipe\\openssh-ssh-agent" };
    }
    return null;
}
function labelTarget(target) {
    if (!target)
        return "none";
    return target.kind === "tcp" ? `${target.host}:${target.port}` : target.path;
}
function parseTarget(value) {
    if (!isRecord(value))
        throw new Error("target 缺失");
    if (value.kind === "tcp") {
        if (typeof value.host !== "string" || value.host.length === 0) {
            throw new Error("target.host 无效");
        }
        if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
            throw new Error("target.port 无效");
        }
        return { kind: "tcp", host: value.host, port: value.port };
    }
    if (value.kind === "pipe" || value.kind === "unix") {
        if (typeof value.path !== "string" || value.path.length === 0) {
            throw new Error("target.path 无效");
        }
        return { kind: value.kind, path: value.path };
    }
    throw new Error("target.kind 不支持");
}
function parseTunnelInput(value) {
    if (!isRecord(value))
        throw new Error("请求体必须是对象");
    const target = parseTarget(value.target);
    if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) {
        throw new Error("port 无效");
    }
    let socksPort = null;
    if (value.socksPort !== undefined && value.socksPort !== null) {
        if (!Number.isInteger(value.socksPort) ||
            value.socksPort < 1 ||
            value.socksPort > 65535) {
            throw new Error("socksPort 无效");
        }
        socksPort = value.socksPort;
    }
    if (typeof value.requestId !== "string" || !REQUEST_ID_PATTERN.test(value.requestId)) {
        throw new Error("requestId 无效");
    }
    if (typeof value.ticket !== "string" || !SECRET_PATTERN.test(value.ticket)) {
        throw new Error("ticket 无效");
    }
    if (typeof value.ack !== "string" || !SECRET_PATTERN.test(value.ack)) {
        throw new Error("ack 无效");
    }
    const requestIdBytes = Buffer.from(value.requestId, "base64url");
    const ticketBytes = Buffer.from(value.ticket, "base64url");
    const ackBytes = Buffer.from(value.ack, "base64url");
    if (requestIdBytes.length !== 9)
        throw new Error("requestId 长度无效");
    if (ticketBytes.length !== TOKEN_BYTES)
        throw new Error("ticket 长度无效");
    if (ackBytes.length !== TOKEN_BYTES)
        throw new Error("ack 长度无效");
    const requestedBy = typeof value.requestedBy === "string" && value.requestedBy.trim().length > 0
        ? value.requestedBy.trim().slice(0, 200)
        : "unknown";
    return {
        target,
        port: value.port,
        socksPort,
        requestIdBytes,
        ticketBytes,
        ackBytes,
        requestedBy,
    };
}
function readJsonBody(req) {
    return new Promise((resolve, reject) => {
        let settled = false;
        let size = 0;
        const chunks = [];
        const finish = (fn, value) => {
            if (settled)
                return;
            settled = true;
            fn(value);
        };
        req.on("data", (chunk) => {
            if (settled)
                return;
            size += chunk.length;
            if (size > BODY_LIMIT) {
                finish(reject, new Error("请求体过大"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => {
            if (settled)
                return;
            try {
                finish(resolve, JSON.parse(Buffer.concat(chunks).toString("utf8")));
            }
            catch {
                finish(reject, new Error("请求体不是合法 JSON"));
            }
        });
        req.on("error", (error) => finish(reject, error));
    });
}
function connectSocket(options, timeoutMs) {
    return new Promise((resolve, reject) => {
        // 半关闭必须保留：ssh 客户端可能只关闭写端，还要继续读 agent 的回复。
        const socket = net.createConnection({ ...options, allowHalfOpen: true });
        openSockets.add(socket);
        socket.once("close", () => openSockets.delete(socket));
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            socket.destroy();
            reject(new Error("连接超时"));
        }, timeoutMs);
        socket.once("error", (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        socket.once("connect", () => {
            if (settled) {
                socket.destroy();
                return;
            }
            settled = true;
            clearTimeout(timer);
            socket.setNoDelay(true);
            // 交接给 tunnel 之前先兜住错误，避免没有 listener 时进程崩溃。
            socket.on("error", () => { });
            resolve(socket);
        });
    });
}
/** 读取固定长度的握手回复；多读到的字节留给后续转发。 */
function readExact(socket, length, timeoutMs, labels = {}) {
    const timeoutMessage = labels.timeout ?? "等待 daemon 确认超时";
    const closedMessage = labels.closed ?? "daemon 连接已关闭";
    return new Promise((resolve, reject) => {
        let buffered = Buffer.alloc(0);
        let settled = false;
        const timer = setTimeout(() => {
            socket.destroy();
            fail(new Error(timeoutMessage));
        }, timeoutMs);
        const cleanup = () => {
            clearTimeout(timer);
            socket.off("data", onData);
            socket.off("close", onClose);
            socket.off("error", onError);
        };
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            reject(error);
        };
        const onData = (chunk) => {
            buffered = Buffer.concat([buffered, chunk]);
            if (buffered.length < length || settled)
                return;
            settled = true;
            cleanup();
            const value = buffered.subarray(0, length);
            const extra = buffered.subarray(length);
            socket.pause();
            if (extra.length > 0)
                socket.unshift(extra);
            resolve(value);
        };
        const onClose = () => fail(new Error(closedMessage));
        const onError = (error) => fail(error);
        socket.on("data", onData);
        socket.once("close", onClose);
        socket.once("error", onError);
        // SOCKS5 握手前 socket 可能刚被上一次 readExact 暂停；监听器挂好后再恢复流动。
        socket.resume();
    });
}
/**
 * 通过 Paseo 桌面端的本地 SOCKS5 连到 daemon 宿主上的 listener。
 * CONNECT 的目标固定写 127.0.0.1：这个地址由 host 代理在 daemon 宿主侧解析，
 * 不是 helper 自己所在的机器，所以远程 client 也能连到 daemon 的 loopback。
 */
async function connectDaemonViaSocks5(socksPort, daemonPort, timeoutMs) {
    const socket = await connectSocket({ host: "127.0.0.1", port: socksPort }, timeoutMs);
    try {
        socket.write(Buffer.from([SOCKS5_VERSION, 0x01, SOCKS5_AUTH_NONE]));
        const greeting = await readExact(socket, 2, timeoutMs, {
            timeout: "host 代理握手超时",
            closed: "host 代理在握手期间断开",
        });
        if (greeting[0] !== SOCKS5_VERSION || greeting[1] !== SOCKS5_AUTH_NONE) {
            throw new Error(`host 代理不接受无认证方式（${greeting.toString("hex")}）`);
        }
        socket.write(Buffer.from([
            SOCKS5_VERSION,
            SOCKS5_CMD_CONNECT,
            0x00,
            SOCKS5_ATYP_IPV4,
            127,
            0,
            0,
            1,
            (daemonPort >> 8) & 0xff,
            daemonPort & 0xff,
        ]));
        const header = await readExact(socket, 4, timeoutMs, {
            timeout: "host 代理没有返回 CONNECT 结果",
            closed: "host 代理在 CONNECT 期间断开",
        });
        if (header[0] !== SOCKS5_VERSION) {
            throw new Error(`host 代理返回了不支持的 SOCKS 版本 ${header[0]}`);
        }
        if (header[1] !== 0x00) {
            throw new Error(`host 代理拒绝连接 daemon（SOCKS5 返回码 ${header[1]}）`);
        }
        if (header[3] === 0x01 || header[3] === 0x04) {
            await readExact(socket, (header[3] === 0x01 ? 4 : 16) + 2, timeoutMs, {
                timeout: "host 代理的 CONNECT 回复不完整",
                closed: "host 代理在 CONNECT 期间断开",
            });
        }
        else if (header[3] === 0x03) {
            // 域名形式的 BND.ADDR：先读长度字节，再读域名和端口。
            const lengthByte = await readExact(socket, 1, timeoutMs, {
                timeout: "host 代理的 CONNECT 回复不完整",
                closed: "host 代理在 CONNECT 期间断开",
            });
            await readExact(socket, lengthByte[0] + 2, timeoutMs, {
                timeout: "host 代理的 CONNECT 回复不完整",
                closed: "host 代理在 CONNECT 期间断开",
            });
        }
        else {
            throw new Error(`host 代理返回了不支持的地址类型 ${header[3]}`);
        }
        return socket;
    }
    catch (error) {
        socket.destroy();
        throw error;
    }
}
function pipeTunnel(left, right) {
    left.pipe(right);
    right.pipe(left);
    const destroyBoth = () => {
        left.destroy();
        right.destroy();
    };
    left.on("error", destroyBoth);
    right.on("error", destroyBoth);
    left.on("close", () => right.destroy());
    right.on("close", () => left.destroy());
}
function readReadyFile(file) {
    try {
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!isRecord(value))
            return null;
        const { version, port, pid, token, startedAt } = value;
        if (typeof version !== "number" || !Number.isInteger(version) || version <= 0)
            return null;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
            return null;
        if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)
            return null;
        if (typeof token !== "string" || token.length < 32)
            return null;
        let helperId = null;
        if (value.helperId !== null && value.helperId !== undefined) {
            if (typeof value.helperId !== "string" || !HELPER_ID_PATTERN.test(value.helperId)) {
                return null;
            }
            helperId = value.helperId;
        }
        if (typeof startedAt !== "string")
            return null;
        let sshAgentTarget = null;
        if (value.sshAgentTarget !== null && value.sshAgentTarget !== undefined) {
            try {
                sshAgentTarget = parseTarget(value.sshAgentTarget);
            }
            catch {
                return null;
            }
        }
        return { version, port, pid, token, helperId, sshAgentTarget, startedAt };
    }
    catch {
        return null;
    }
}
function healthProof(token, challenge) {
    return crypto.createHmac("sha256", Buffer.from(token, "utf8")).update(challenge).digest("base64url");
}
/** 应答里的 proof 是 helper 用 token 对挑战做的 HMAC；不知道 token 的应答方算不出来。 */
function proofMatches(ready, challenge, proof) {
    if (typeof proof !== "string")
        return false;
    const expected = Buffer.from(healthProof(ready.token, challenge), "utf8");
    const provided = Buffer.from(proof, "utf8");
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
}
/**
 * 探测 ready.json 记录的 helper 是否还在应答。请求头里的随机挑战要由 helper 用 token 做 HMAC 回在应答的
 * proof 里：Bearer token 只证明调用方有 token，证明不了端口上应答的是谁，端口被别的服务复用后，
 * 不能按它的应答去结束进程或清理 ready.json。
 * 版本低于 PROOF_VERSION 的旧版 helper 不会回 proof，只能沿用“200 + ok + pid”的判断。
 */
function checkHealth(ready, timeoutMs = HEALTH_TIMEOUT_MS) {
    const requiresProof = ready.version >= PROOF_VERSION;
    const challenge = crypto.randomBytes(CHALLENGE_BYTES).toString("base64url");
    return new Promise((resolve) => {
        const request = http.get({
            host: "127.0.0.1",
            port: ready.port,
            path: "/health",
            headers: { Authorization: `Bearer ${ready.token}`, [CHALLENGE_HEADER]: challenge },
            timeout: timeoutMs,
        }, (response) => {
            if (response.statusCode !== 200) {
                response.resume();
                resolve(null);
                return;
            }
            const chunks = [];
            let size = 0;
            response.on("data", (chunk) => {
                size += chunk.length;
                if (size > BODY_LIMIT) {
                    response.destroy();
                    resolve(null);
                    return;
                }
                chunks.push(chunk);
            });
            response.on("error", () => resolve(null));
            response.on("end", () => {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (!isRecord(body) ||
                        body.ok !== true ||
                        !Number.isInteger(body.pid) ||
                        body.pid <= 0 ||
                        (requiresProof && !proofMatches(ready, challenge, body.proof))) {
                        resolve(null);
                        return;
                    }
                    resolve({
                        pid: body.pid,
                        version: typeof body.version === "number" ? body.version : 0,
                    });
                }
                catch {
                    resolve(null);
                }
            });
        });
        request.on("timeout", () => {
            request.destroy();
            resolve(null);
        });
        request.on("error", () => resolve(null));
    });
}
function isZombie(pid) {
    if (process.platform !== "linux")
        return false;
    try {
        // /proc/<pid>/stat 的 comm 字段可能包含空格和右括号，从最后一个 ") " 之后取状态字符。
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const closing = stat.lastIndexOf(")");
        return closing !== -1 && stat[closing + 2] === "Z";
    }
    catch {
        return false;
    }
}
function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        // EPERM 说明进程存在，只是当前用户没有权限给它发信号。
        return errorCode(error) === "EPERM";
    }
    // 已经退出但父进程还没回收的进程也是僵尸，不能当成还在运行。
    return !isZombie(pid);
}
async function waitForExit(pid, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!isProcessAlive(pid))
            return true;
        await delay(150);
    }
    return !isProcessAlive(pid);
}
function sendSignal(pid, signal) {
    try {
        process.kill(pid, signal);
        return true;
    }
    catch (error) {
        if (errorCode(error) === "ESRCH")
            return false;
        throw error;
    }
}
/** 只在 ready.json 仍记录这个 pid 时删除，避免误删新 helper 写的 ready。 */
function removeReadyFile(file, pid) {
    const current = readReadyFile(file);
    if (current && current.pid !== pid)
        return;
    try {
        fs.unlinkSync(file);
    }
    catch (error) {
        if (errorCode(error) !== "ENOENT")
            throw error;
    }
}
function resolveAction(argv) {
    const raw = argv[2] ?? "start";
    const action = raw.trim();
    if (action === "start" ||
        action === "status" ||
        action === "stop" ||
        action === "restart" ||
        action === "background") {
        return action;
    }
    throw new Error(`未知动作：${raw}。可用动作：start、status、stop、restart`);
}
async function showStatus(paths) {
    const ready = readReadyFile(paths.readyFile);
    if (!ready) {
        console.log("[client-helper] stopped：没有 ready.json");
        return;
    }
    const health = await checkHealth(ready);
    const alive = isProcessAlive(ready.pid);
    console.log(`[client-helper] ${health ? "running" : "not responding"}`);
    console.log(`  pid：${ready.pid}`);
    console.log(`  端口：${ready.port}`);
    console.log(`  版本：${ready.version}`);
    console.log(`  启动时间：${ready.startedAt}`);
    console.log(`  ssh-agent：${labelTarget(ready.sshAgentTarget)}`);
    if (!health) {
        console.log(alive
            ? "  /health 没有来自 helper 的有效应答。stop 只会清理 ready.json，不会结束进程；请手动结束该进程。"
            : "  ready.json 是残留记录，可以运行 start 或 stop 清理。");
    }
}
async function stopHelper(paths) {
    const ready = readReadyFile(paths.readyFile);
    if (!ready) {
        console.log("[client-helper] stopped：没有 ready.json");
        return;
    }
    // 只有 checkHealth 认可的应答才说明 ready.json 记录的 helper 还在监听这个端口；
    // 否则不能按 ready.json 里的 PID 发信号，否则 PID 被复用时可能结束无关进程。
    const health = await checkHealth(ready);
    if (!health) {
        console.log(`[client-helper] /health 没有来自 helper 的有效应答，按残留记录清理 ready.json，不结束进程 ${ready.pid}`);
        removeReadyFile(paths.readyFile, ready.pid);
        return;
    }
    if (!isProcessAlive(health.pid)) {
        console.log(`[client-helper] 进程 ${health.pid} 已经退出，清理残留的 ready.json`);
        removeReadyFile(paths.readyFile, ready.pid);
        return;
    }
    if (!sendSignal(health.pid, "SIGTERM")) {
        console.log(`[client-helper] 进程 ${health.pid} 已经退出`);
        removeReadyFile(paths.readyFile, ready.pid);
        return;
    }
    if (!(await waitForExit(health.pid, STOP_TIMEOUT_MS))) {
        console.log(`[client-helper] 进程 ${health.pid} 没有在 ${STOP_TIMEOUT_MS}ms 内退出，强制结束`);
        sendSignal(health.pid, "SIGKILL");
        if (!(await waitForExit(health.pid, KILL_TIMEOUT_MS))) {
            throw new Error(`无法停止进程 ${health.pid}`);
        }
    }
    // Windows 上 process.kill 直接终止进程，不会触发 helper 的 exit 清理，
    // 因此无论哪种平台都由 stop 负责清掉残留的 ready.json。
    removeReadyFile(paths.readyFile, ready.pid);
    console.log(`[client-helper] 已停止：pid ${health.pid}`);
}
/** 日志文件名只用数字、字母和短横线；Windows 文件名不允许冒号，其他平台保持同一格式。 */
function backgroundLogPaths(paths) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    return {
        outFile: path.join(paths.helperHome, `helper-${stamp}.out.log`),
        errFile: path.join(paths.helperHome, `helper-${stamp}.err.log`),
    };
}
/**
 * background 动作：拉起脱离当前控制台的 start 子进程，确认它就绪后立即返回。
 * Windows 上关闭 PowerShell 会向前台子进程发送控制台关闭事件，Start-Process
 * 重定向的进程依然会因此退出；detached 子进程不依附当前控制台，才能继续运行。
 */
async function startHelperInBackground(paths) {
    ensurePrivateDir(paths.helperHome);
    const existing = readReadyFile(paths.readyFile);
    if (existing && (await checkHealth(existing))) {
        console.log(`[client-helper] already running：pid ${existing.pid}，端口 ${existing.port}，版本 ${existing.version}`);
        return;
    }
    const { outFile, errFile } = backgroundLogPaths(paths);
    const outFd = fs.openSync(outFile, "a", 0o600);
    const errFd = fs.openSync(errFile, "a", 0o600);
    const child = (0, node_child_process_1.spawn)(process.execPath, [__filename, "start"], {
        cwd: paths.helperHome,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", outFd, errFd],
        // cwd 换成了 helper 目录；PASEO_HOME 是相对路径时，子进程按新 cwd 解析会落到别处，所以固定传解析好的绝对路径。
        env: {
            ...process.env,
            PASEO_HOME: paths.paseoHome,
            ELECTRON_RUN_AS_NODE: "1",
            CLIENT_HELPER_BACKGROUND: "1",
        },
    });
    // 子进程已经继承了日志 fd；父进程关掉自己的副本，等待期间不再占着句柄。
    fs.closeSync(outFd);
    fs.closeSync(errFd);
    // spawn 失败通过异步 error 事件上报，这里只记录，循环里统一处理。
    const spawnErrors = [];
    child.once("error", (error) => spawnErrors.push(error));
    const deadline = Date.now() + BACKGROUND_WAIT_MS;
    try {
        for (;;) {
            if (spawnErrors.length > 0) {
                console.error(`[client-helper] 无法启动后台 helper：${errorMessage(spawnErrors[0])}`);
                console.error(`  stderr：${errFile}`);
                process.exitCode = 1;
                return;
            }
            const remaining = deadline - Date.now();
            const ready = remaining > 0 ? readReadyFile(paths.readyFile) : null;
            if (ready && (await checkHealth(ready, Math.min(HEALTH_TIMEOUT_MS, remaining)))) {
                console.log(`[client-helper] 已在后台启动：pid ${ready.pid}，端口 ${ready.port}`);
                console.log(`  stdout：${outFile}`);
                console.log(`  stderr：${errFile}`);
                return;
            }
            if (child.exitCode !== null || child.signalCode !== null) {
                const detail = child.exitCode !== null ? `退出码 ${child.exitCode}` : `终止信号 ${child.signalCode}`;
                console.error(`[client-helper] 后台 helper 提前退出：${detail}`);
                console.error(`  stderr：${errFile}`);
                process.exitCode = 1;
                return;
            }
            if (Date.now() >= deadline) {
                console.log("[client-helper] helper 仍在后台启动，稍后用 status 查看");
                console.log(`  stdout：${outFile}`);
                console.log(`  stderr：${errFile}`);
                return;
            }
            await delay(BACKGROUND_POLL_MS);
        }
    }
    finally {
        // 父进程不再等待子进程；它已经脱离控制台，启动脚本退出后仍会继续运行。
        child.unref();
    }
}
function sendJson(res, status, payload, origin) {
    const body = JSON.stringify(payload);
    const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    };
    if (origin) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers.Vary = "Origin";
    }
    res.writeHead(status, headers);
    res.end(body);
}
function resolveOrigin(req) {
    const origin = req.headers.origin;
    if (origin === undefined)
        return { allowed: true, origin: null };
    if (origin === "paseo://app")
        return { allowed: true, origin };
    try {
        const url = new URL(origin);
        if (url.protocol === "http:" &&
            (url.hostname === "localhost" || url.hostname === "127.0.0.1")) {
            return { allowed: true, origin };
        }
    }
    catch {
        // 非法 Origin 按不允许处理
    }
    return { allowed: false, origin: null };
}
async function startHelper(paths) {
    ensurePrivateDir(paths.helperHome);
    ensurePrivateDir(paths.readyDir);
    ensureReadyLink(paths.paseoHome, paths.readyDir);
    // 两个 start 同时执行时，不能都通过 health 检查后各自写 ready.json。
    const releaseStartLock = acquireStartLock(paths);
    let lockHeld = true;
    const releaseLock = () => {
        if (!lockHeld)
            return;
        lockHeld = false;
        try {
            releaseStartLock();
        }
        catch (error) {
            // 释放失败不能拖垮退出清理；残留锁会在下一次 start 时按 PID 判断后清掉。
            console.error(`[client-helper] 释放启动锁失败：${errorMessage(error)}`);
        }
    };
    // 单实例判断：同一 Paseo home 已经有健康实例时不再启动第二个，避免抢 ready.json。
    // health 失败的记录不再相信其中的 PID：直接按残留记录清理后继续启动。
    const existing = readReadyFile(paths.readyFile);
    if (existing) {
        if (await checkHealth(existing)) {
            console.log(`[client-helper] already running：pid ${existing.pid}，端口 ${existing.port}，版本 ${existing.version}`);
            if (!existing.helperId) {
                console.log("  这是旧版 helper 的 ready.json，运行 restart 可以替换成当前版本");
            }
            releaseLock();
            return;
        }
        console.log(`[client-helper] 清理 pid ${existing.pid} 残留的 ready.json`);
        removeReadyFile(paths.readyFile, existing.pid);
    }
    const helperId = loadOrCreateHelperId(paths);
    const token = crypto.randomBytes(TOKEN_BYTES).toString("base64url");
    const tokenBuffer = Buffer.from(token, "utf8");
    const sshAgentTarget = resolveSshAgentTarget();
    let server = null;
    let listenPort = null;
    let cleanedUp = false;
    function cleanup() {
        if (cleanedUp)
            return;
        cleanedUp = true;
        releaseLock();
        try {
            if (server)
                server.close();
        }
        catch {
            // 进程退出阶段忽略关闭错误
        }
        for (const socket of openSockets)
            socket.destroy();
        openSockets.clear();
        try {
            const current = readReadyFile(paths.readyFile);
            // 只删除自己写的 ready，避免后启动的 helper 被先退出的实例误删。
            if (current && current.pid === process.pid && current.token === token) {
                fs.unlinkSync(paths.readyFile);
            }
        }
        catch {
            // ready 不存在或已经被别的实例覆盖时保持现状
        }
    }
    function hostAllowed(req) {
        if (listenPort === null)
            return false;
        const host = req.headers.host;
        return host === `127.0.0.1:${listenPort}` || host === `localhost:${listenPort}`;
    }
    function authorized(req) {
        const header = req.headers.authorization;
        if (typeof header !== "string" || !header.startsWith("Bearer "))
            return false;
        const provided = Buffer.from(header.slice("Bearer ".length), "utf8");
        if (provided.length !== tokenBuffer.length)
            return false;
        return crypto.timingSafeEqual(provided, tokenBuffer);
    }
    function sendPreflight(req, res, origin) {
        const headers = {
            "Access-Control-Max-Age": "600",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "authorization, content-type",
        };
        if (origin) {
            headers["Access-Control-Allow-Origin"] = origin;
            headers.Vary = "Origin";
        }
        if (req.headers["access-control-request-private-network"] === "true") {
            headers["Access-Control-Allow-Private-Network"] = "true";
        }
        res.writeHead(204, headers);
        res.end();
    }
    async function handleTunnel(req, res, origin) {
        let input;
        try {
            input = parseTunnelInput(await readJsonBody(req));
        }
        catch (error) {
            sendJson(res, 400, { error: errorMessage(error) }, origin);
            return;
        }
        let targetSocket;
        try {
            const options = input.target.kind === "tcp"
                ? { host: input.target.host, port: input.target.port }
                : { path: input.target.path };
            targetSocket = await connectSocket(options, TARGET_CONNECT_TIMEOUT_MS);
        }
        catch (error) {
            console.error(`[client-helper] 连接目标失败：${errorMessage(error)}`);
            sendJson(res, 502, { error: `无法连接目标：${errorMessage(error)}` }, origin);
            return;
        }
        let daemonSocket;
        try {
            daemonSocket = input.socksPort
                ? await connectDaemonViaSocks5(input.socksPort, input.port, DAEMON_CONNECT_TIMEOUT_MS)
                : await connectSocket({ host: "127.0.0.1", port: input.port }, DAEMON_CONNECT_TIMEOUT_MS);
        }
        catch (error) {
            targetSocket.destroy();
            const prefix = input.socksPort
                ? "无法通过客户端 host 代理连接 daemon"
                : "无法连接 daemon（127.0.0.1 是 helper 所在机器的 loopback；如果 daemon 在另一台机器，需要先在 Paseo 里打开一次内置浏览器初始化 host 代理）";
            sendJson(res, 502, { error: `${prefix}：${errorMessage(error)}` }, origin);
            return;
        }
        // ticket 让 daemon 确认 helper，ack 让 helper 确认对端确实是 daemon：
        // ack 只经过可信的 Paseo 通道，127.0.0.1 上的其他监听者拿不到。
        daemonSocket.write(input.ticketBytes);
        try {
            const received = await readExact(daemonSocket, TOKEN_BYTES, ACK_TIMEOUT_MS);
            if (!crypto.timingSafeEqual(received, input.ackBytes)) {
                throw new Error("daemon 确认不匹配");
            }
        }
        catch (error) {
            daemonSocket.destroy();
            targetSocket.destroy();
            console.error(`[client-helper] 无法确认 daemon：${errorMessage(error)}`);
            sendJson(res, 502, { error: `无法确认 daemon：${errorMessage(error)}` }, origin);
            return;
        }
        // 目标在连 daemon 和等 ack 期间出错时已经被销毁，close 事件也在这时发过了，
        // 之后再 pipeTunnel 不会关闭 daemon 一端，ssh 客户端会一直等下去。
        if (targetSocket.destroyed) {
            daemonSocket.destroy();
            sendJson(res, 502, { error: "目标连接在握手期间已断开" }, origin);
            return;
        }
        if (daemonSocket.destroyed) {
            targetSocket.destroy();
            sendJson(res, 502, { error: "daemon 连接在握手期间已断开" }, origin);
            return;
        }
        // daemon 收到这个字节才把通道交给调用方。放在目标存活检查之后，
        // 避免目标已断开时 daemon 仍返回成功、调用方来不及回退。
        daemonSocket.write(Buffer.from([DAEMON_CONFIRM_BYTE]));
        pipeTunnel(targetSocket, daemonSocket);
        sendJson(res, 200, { ok: true }, origin);
        console.log(`[client-helper] tunnel ${input.requestedBy} -> ${labelTarget(input.target)} 已建立`);
    }
    async function handleRequest(req, res) {
        req.on("error", () => { });
        res.on("error", () => { });
        if (!hostAllowed(req)) {
            res.writeHead(403);
            res.end();
            return;
        }
        const originResult = resolveOrigin(req);
        if (!originResult.allowed) {
            res.writeHead(403);
            res.end();
            return;
        }
        const origin = originResult.origin;
        if (req.method === "OPTIONS") {
            sendPreflight(req, res, origin);
            return;
        }
        if (!authorized(req)) {
            sendJson(res, 401, { error: "unauthorized" }, origin);
            return;
        }
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${listenPort ?? 0}`);
        if (req.method === "GET" && url.pathname === "/health") {
            const payload = {
                ok: true,
                version: HELPER_VERSION,
                pid: process.pid,
                helperId,
                sshAgentTarget,
            };
            // 命令行动作（status/stop/start/restart/background）总是带挑战，要拿到 proof 才认可应答；
            // 渲染进程只读状态，不带挑战，也不需要 proof。
            const challenge = req.headers[CHALLENGE_HEADER];
            if (typeof challenge === "string" && CHALLENGE_PATTERN.test(challenge)) {
                payload.proof = healthProof(token, challenge);
            }
            sendJson(res, 200, payload, origin);
            return;
        }
        if (req.method === "POST" && url.pathname === "/tunnel") {
            await handleTunnel(req, res, origin);
            return;
        }
        sendJson(res, 404, { error: "not found" }, origin);
    }
    server = http.createServer((req, res) => {
        void handleRequest(req, res).catch((error) => {
            console.error(`[client-helper] 请求处理失败：${errorMessage(error)}`);
            if (res.headersSent) {
                res.destroy();
                return;
            }
            try {
                sendJson(res, 500, { error: "内部错误" }, null);
            }
            catch {
                res.destroy();
            }
        });
    });
    server.on("connection", (socket) => {
        openSockets.add(socket);
        socket.on("close", () => openSockets.delete(socket));
    });
    server.on("clientError", (_error, socket) => {
        if (socket.writable)
            socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
    server.on("error", (error) => {
        console.error(`[client-helper] HTTP server 错误：${errorMessage(error)}`);
        cleanup();
        process.exit(1);
    });
    server.listen(0, "127.0.0.1", () => {
        if (!server)
            return;
        const address = server.address();
        if (!address || typeof address === "string") {
            console.error("[client-helper] 无法取得监听端口");
            cleanup();
            process.exit(1);
            return;
        }
        const port = address.port;
        listenPort = port;
        const ready = {
            version: HELPER_VERSION,
            port,
            pid: process.pid,
            token,
            helperId,
            sshAgentTarget,
            startedAt: new Date().toISOString(),
        };
        const tempFile = path.join(paths.readyDir, `.ready-${process.pid}-${Date.now()}.tmp`);
        try {
            fs.writeFileSync(tempFile, JSON.stringify(ready), { mode: 0o600 });
            fs.renameSync(tempFile, paths.readyFile);
            try {
                fs.chmodSync(paths.readyFile, 0o600);
            }
            catch {
                // Windows 上忽略
            }
        }
        catch (error) {
            try {
                fs.rmSync(tempFile, { force: true });
            }
            catch {
                // 忽略清理失败
            }
            console.error(`[client-helper] 写入 ready.json 失败：${errorMessage(error)}`);
            cleanup();
            process.exit(1);
            return;
        }
        // ready.json 已经可被发现，启动窗口结束；之后新启动的进程会走 already running。
        releaseLock();
        console.log(`[client-helper] 已就绪：http://127.0.0.1:${port}`);
        console.log(`[client-helper] Paseo home：${paths.paseoHome}`);
        console.log(`[client-helper] helper id：${helperId}`);
        console.log(`[client-helper] ssh-agent 目标：${labelTarget(sshAgentTarget)}`);
        if (process.env.CLIENT_HELPER_BACKGROUND === "1") {
            console.log("[client-helper] 正在后台运行；用启动脚本的 stop 动作停止");
        }
        else {
            console.log("[client-helper] 按 Ctrl+C 停止");
        }
    });
    const shutdown = () => {
        cleanup();
        process.exit(0);
    };
    // SIGHUP 覆盖关闭终端和 Windows 关闭控制台窗口这几种前台退出方式；
    // SIGBREAK 是 Windows 额外支持的控制台事件。
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    process.on("SIGHUP", shutdown);
    process.on("SIGBREAK", shutdown);
    process.on("exit", cleanup);
    process.on("uncaughtException", (error) => {
        console.error(`[client-helper] 未捕获异常：${errorMessage(error)}`);
        cleanup();
        process.exit(1);
    });
    process.on("unhandledRejection", (error) => {
        console.error(`[client-helper] 未处理 rejection：${errorMessage(error)}`);
        cleanup();
        process.exit(1);
    });
}
async function main() {
    const action = resolveAction(process.argv);
    const paths = resolveHelperPaths(process.env);
    switch (action) {
        case "start":
            await startHelper(paths);
            return;
        case "status":
            await showStatus(paths);
            return;
        case "stop":
            await stopHelper(paths);
            return;
        case "restart":
            // restart 在一个进程里顺序完成 stop 和启动，Windows 上启动这一步和 background 动作一样转入后台。
            // 不能让 Windows 的启动脚本把 restart 拆成 stop 和 background 两次调用：PowerShell 在控制台里调用
            // GUI 子系统的 Paseo.exe 不会等它退出，两个进程会并发，background 抢在 stop 之前看到还在运行的旧实例
            // 就按 already running 返回，结果只停不起，见 bin/start-helper.ps1。
            // stop 失败不阻止重新启动，例如旧实例的 ready.json 已经损坏。
            try {
                await stopHelper(paths);
            }
            catch (error) {
                console.error(`[client-helper] ${errorMessage(error)}，继续启动`);
            }
            if (process.platform === "win32")
                await startHelperInBackground(paths);
            else
                await startHelper(paths);
            return;
        case "background":
            await startHelperInBackground(paths);
            return;
    }
}
void main().catch((error) => {
    console.error(`[client-helper] 执行失败：${errorMessage(error)}`);
    process.exit(1);
});
