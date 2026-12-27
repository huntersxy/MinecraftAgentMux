import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Client } from "ssh2";

export class SftpCliError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "SftpCliError";
    this.cause = cause;
  }
}

export async function withSftp(config, callback) {
  if (!config) throw new SftpCliError("配置文件中缺少 sftp 段，无法使用 SFTP 命令");
  const connection = new Client();
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(new SftpCliError(`SFTP 连接失败: ${error.message}`, error));
    connection.once("ready", () => {
      connection.removeListener("error", onError);
      resolve();
    });
    connection.once("error", onError);
    try {
      connection.connect({
        host: config.host,
        port: config.port,
        username: config.username,
        password: config.password,
        readyTimeout: 30000,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
      });
    } catch (error) {
      reject(new SftpCliError(`SFTP 连接失败: ${error.message}`, error));
    }
  });
  connection.on("error", () => {});
  try {
    const sftp = await new Promise((resolve, reject) => {
      connection.sftp((error, client) => (error ? reject(new SftpCliError(`打开 SFTP 会话失败: ${error.message}`, error)) : resolve(client)));
    });
    try {
      return await callback(sftp);
    } finally {
      try {
        sftp.end();
      } catch {
        // Ignore close failures.
      }
    }
  } finally {
    connection.end();
  }
}

export async function listDirectory(sftp, remotePath = ".") {
  return new Promise((resolve, reject) => {
    sftp.readdir(remotePath, (error, entries) => {
      if (error) return reject(new SftpCliError(`读取目录失败 ${remotePath}: ${error.message}`, error));
      resolve(entries.map((entry) => ({
        name: entry.filename,
        size: entry.attrs.size,
        mtime: entry.attrs.mtime,
        mode: entry.attrs.mode,
        longname: entry.longname,
        isDirectory: entry.attrs.isDirectory(),
        isFile: entry.attrs.isFile(),
        isSymbolicLink: entry.attrs.isSymbolicLink(),
      })));
    });
  });
}

export async function statPath(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (error, attrs) => {
      if (error) return reject(new SftpCliError(`读取远端信息失败 ${remotePath}: ${error.message}`, error));
      resolve({
        size: attrs.size,
        mtime: attrs.mtime,
        mode: attrs.mode,
        uid: attrs.uid,
        gid: attrs.gid,
        isDirectory: attrs.isDirectory(),
        isFile: attrs.isFile(),
        isSymbolicLink: attrs.isSymbolicLink(),
      });
    });
  });
}

export async function downloadFile(sftp, remotePath, localPath) {
  await mkdir(path.dirname(path.resolve(localPath)), { recursive: true });
  await new Promise((resolve, reject) => {
    const readStream = sftp.createReadStream(remotePath);
    const writeStream = createWriteStream(localPath);
    readStream.on("error", (error) => reject(new SftpCliError(`下载失败 ${remotePath}: ${error.message}`, error)));
    writeStream.on("error", (error) => reject(new SftpCliError(`写入本地文件失败 ${localPath}: ${error.message}`, error)));
    pipeline(readStream, writeStream).then(resolve, reject);
  });
  const local = await stat(localPath);
  return { bytes: local.size };
}

export async function uploadFile(sftp, localPath, remotePath) {
  const local = await stat(localPath);
  if (!local.isFile()) throw new SftpCliError(`本地上传仅支持普通文件: ${localPath}`);
  const parent = path.posix.dirname(remotePath);
  if (parent && parent !== ".") await ensureDirectory(sftp, parent);
  await new Promise((resolve, reject) => {
    const readStream = createReadStream(localPath);
    const writeStream = sftp.createWriteStream(remotePath);
    readStream.on("error", (error) => reject(new SftpCliError(`读取本地文件失败 ${localPath}: ${error.message}`, error)));
    writeStream.on("error", (error) => reject(new SftpCliError(`上传失败 ${remotePath}: ${error.message}`, error)));
    pipeline(readStream, writeStream).then(resolve, reject);
  });
  const remote = await statPath(sftp, remotePath);
  if (remote.size !== local.size) {
    throw new SftpCliError(`上传后大小校验失败: 本地 ${local.size} 字节，远端 ${remote.size} 字节`);
  }
  return { bytes: local.size };
}

export async function ensureDirectory(sftp, remotePath) {
  const absolute = remotePath.startsWith("/");
  const parts = remotePath.split("/").filter((part) => part && part !== ".");
  if (parts.includes("..")) throw new SftpCliError(`非法路径: ${remotePath}`);
  let current = absolute ? "/" : ".";
  for (const part of parts) {
    current = current === "/" ? `/${part}` : current === "." ? part : `${current}/${part}`;
    let exists = false;
    try {
      const attrs = await statPath(sftp, current);
      if (!attrs.isDirectory) throw new SftpCliError(`路径已存在但不是目录: ${current}`);
      exists = true;
    } catch (error) {
      if (error instanceof SftpCliError && error.message.startsWith("路径已存在")) throw error;
    }
    if (!exists) {
      await new Promise((resolve, reject) => {
        sftp.mkdir(current, (error) => (error ? reject(new SftpCliError(`创建目录失败 ${current}: ${error.message}`, error)) : resolve()));
      });
    }
  }
  return current;
}

export async function removeRemote(sftp, remotePath, { recursive = false } = {}) {
  const attrs = await statPath(sftp, remotePath);
  if (attrs.isDirectory) {
    if (!recursive) throw new SftpCliError(`远端是目录，需要 --recursive 才能递归删除: ${remotePath}`);
    const entries = await listDirectory(sftp, remotePath);
    for (const entry of entries) {
      await removeRemote(sftp, `${remotePath.replace(/\/+$/, "")}/${entry.name}`, { recursive: true });
    }
    await new Promise((resolve, reject) => {
      sftp.rmdir(remotePath, (error) => (error ? reject(new SftpCliError(`删除目录失败 ${remotePath}: ${error.message}`, error)) : resolve()));
    });
  } else {
    await new Promise((resolve, reject) => {
      sftp.unlink(remotePath, (error) => (error ? reject(new SftpCliError(`删除文件失败 ${remotePath}: ${error.message}`, error)) : resolve()));
    });
  }
}
