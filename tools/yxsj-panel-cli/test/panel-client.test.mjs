import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cleanRemotePath, PanelApiError, PanelClient, splitParentName } from "../src/panel-client.mjs";

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function makeClient(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
  const client = new PanelClient({ baseUrl: "https://panel.example.com/", apiKey: "token", fetchImpl });
  return { client, calls };
}

test("lists and resolves servers", async () => {
  const { client, calls } = makeClient(() => jsonResponse({
    data: [{ attributes: { identifier: "abc12345", uuid: "uuid-1", name: "My Server" } }],
  }));
  const servers = await client.getServers();
  assert.equal(servers[0].identifier, "abc12345");
  assert.equal(calls[0].url, "https://panel.example.com/api/client");
  assert.equal(calls[0].init.headers.Authorization, "Bearer token");
  assert.equal((await client.resolveServer("My Server")).identifier, "abc12345");
  assert.equal((await client.resolveServer("uuid-1")).identifier, "abc12345");
  await assert.rejects(() => client.resolveServer("missing"), PanelApiError);
});

test("sends power and console commands", async () => {
  const { client, calls } = makeClient(() => new Response(null, { status: 204 }));
  await client.sendPower("abc12345", "restart");
  await client.sendCommand("abc12345", "list");
  assert.equal(calls[0].url, "https://panel.example.com/api/client/servers/abc12345/power");
  assert.equal(calls[0].init.body, JSON.stringify({ signal: "restart" }));
  assert.equal(calls[1].init.body, JSON.stringify({ command: "list" }));
  await assert.rejects(() => client.sendPower("abc12345", "nope"), PanelApiError);
});

test("startup variables and docker image endpoints", async () => {
  const { client, calls } = makeClient((url) => {
    if (url.endsWith("/startup")) return jsonResponse({ data: [{ attributes: { env_variable: "SERVER_JAR", server_value: "server.jar" } }], meta: { startup_command: "java" } });
    return new Response(null, { status: 204 });
  });
  const startup = await client.getStartup("abc12345");
  assert.equal(startup.variables[0].env_variable, "SERVER_JAR");
  await client.updateStartupVariable("abc12345", "OPT_ARGS", "");
  assert.equal(calls[1].url, "https://panel.example.com/api/client/servers/abc12345/startup/variable");
  assert.equal(calls[1].init.method, "PUT");
  assert.deepEqual(JSON.parse(calls[1].init.body), { key: "OPT_ARGS", value: "" });
  await client.setDockerImage("abc12345", "registry.example.com/java:21");
  assert.equal(calls[2].url, "https://panel.example.com/api/client/servers/abc12345/settings/docker-image");
  assert.equal(calls[2].init.body, JSON.stringify({ docker_image: "registry.example.com/java:21" }));
});

test("reads and writes text files normally", async () => {
  const { client, calls } = makeClient((url) => {
    if (url.includes("/files/contents")) return new Response('{"not":"parsed"}', { status: 200, headers: { "content-type": "text/plain" } });
    return new Response(null, { status: 204 });
  });
  assert.equal(await client.readFile("abc12345", "/config/test.json"), '{"not":"parsed"}');
  await client.writeFile("abc12345", "/config/test.json", "hello");
  assert.match(calls[1].url, /files\/write\?file=config%2Ftest.json$/);
  assert.equal(calls[1].init.body, "hello");
});

test("file listing, folders, deletes and rename use panel API shapes", async () => {
  const { client, calls } = makeClient((url) => {
    if (url.includes("/files/list")) return jsonResponse({ data: [{ attributes: { name: "mods", is_file: false, is_symlink: false, size: 4096 } }] });
    return new Response(null, { status: 204 });
  });
  const entries = await client.listFiles("abc12345", "/mods");
  assert.equal(entries[0].name, "mods");
  assert.match(calls[0].url, /files\/list\?directory=%2Fmods$/);
  await client.createDirectory("abc12345", "/config/newdir");
  assert.deepEqual(JSON.parse(calls[1].init.body), { root: "/config", name: "newdir" });
  await client.deleteFiles("abc12345", ["/config/a.txt", "/config/b.txt", "/other.txt"]);
  assert.deepEqual(JSON.parse(calls[2].init.body), { root: "/config", files: ["a.txt", "b.txt"] });
  assert.deepEqual(JSON.parse(calls[3].init.body), { root: "/", files: ["other.txt"] });
  await client.renameFile("abc12345", "/a.txt", "/b.txt");
  assert.equal(calls[4].init.method, "PUT");
  assert.deepEqual(JSON.parse(calls[4].init.body), { root: "/", files: [{ from: "a.txt", to: "b.txt" }] });
});

test("downloads via signed URL without leaking API Authorization", async () => {
  const { client, calls } = makeClient((url, init) => {
    if (url.includes("/files/download")) return jsonResponse({ attributes: { url: "https://node.example.com/download/signed" } });
    return new Response("file-content", { status: 200 });
  });
  const buffer = await client.downloadFileBuffer("abc12345", "/logs/latest.log");
  assert.equal(buffer.toString("utf8"), "file-content");
  assert.equal(calls[1].url, "https://node.example.com/download/signed");
  assert.equal(calls[1].init.headers, undefined);
});

test("uploads local files as multipart form data", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "yxsj-panel-upload-"));
  const localPath = path.join(directory, "hello.txt");
  await writeFile(localPath, "hello upload", "utf8");
  const { client, calls } = makeClient((url) => {
    if (url.includes("/files/upload")) return jsonResponse({ attributes: { url: "https://node.example.com/upload/signed" } });
    return new Response(null, { status: 200 });
  });
  const result = await client.uploadFile("abc12345", localPath, "/config");
  assert.equal(result.remoteName, "hello.txt");
  assert.equal(result.bytes, 12);
  assert.equal(calls[1].init.method, "POST");
  assert.match(calls[1].url, /upload\/signed\?directory=%2Fconfig$/);
  assert.ok(calls[1].init.body instanceof FormData);
  assert.equal(calls[1].init.body.get("files").name, "hello.txt");
});

test("API error message is extracted from Pterodactyl error payload", async () => {
  const { client } = makeClient(() => jsonResponse({ errors: [{ code: "NotFoundHttpException", status: "404", detail: "Server not found" }] }, 404));
  await assert.rejects(() => client.getServer("bad"), (error) => error instanceof PanelApiError && error.status === 404 && /Server not found/.test(error.message));
});

test("remote path helpers reject traversal", () => {
  assert.equal(cleanRemotePath("/logs/latest.log"), "logs/latest.log");
  assert.throws(() => cleanRemotePath("../etc/passwd"));
  assert.deepEqual(splitParentName("/config/test.toml"), { parent: "/config", name: "test.toml" });
  assert.deepEqual(splitParentName("/top"), { parent: "/", name: "top" });
});
