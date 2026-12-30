// Loaded with `node --import` to replace GitHub's API in server tests.
// State lives in STUB_DIR so it survives killing the server.
import fs from "fs";
import path from "path";

const file = (name) => path.join(process.env.STUB_DIR, name);
const read = (name) =>
  fs.existsSync(file(name)) ? fs.readFileSync(file(name), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
const hangForever = () => new Promise(() => setInterval(() => {}, 1000));

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (url.hostname !== "api.github.com") throw new Error(`Unexpected request to ${url.hostname}`);
  const p = url.pathname;
  const method = init.method ?? "GET";

  if (p.endsWith("/access_tokens")) {
    return json({ token: "t", expires_at: new Date(Date.now() + 3600e3).toISOString(), permissions: {} }, 201);
  }
  if (p.endsWith("/files")) {
    fs.appendFileSync(file("scans"), "1\n");
    if (process.env.STUB_HANG === "scan") await hangForever();
    return json([{ filename: "a.js", status: "added", patch: '@@ -0,0 +1,1 @@\n+const password = "hunter2x";' }]);
  }
  if (p.endsWith("/reviews")) {
    if (method === "GET") return json(read("reviews"));
    const body = JSON.parse(init.body);
    fs.appendFileSync(file("reviews"), JSON.stringify({ body: body.body, user: { type: "Bot" } }) + "\n");
    // GitHub stored the review, but the server dies before hearing back.
    if (process.env.STUB_HANG === "review") await hangForever();
    return json({ id: 1 });
  }
  if (/\/pulls\/\d+$/.test(p)) {
    return json({ head: { sha: "a".repeat(40) }, base: { sha: "b".repeat(40) }, user: { login: "dev" } });
  }
  if (p.includes("/commits/")) return json({ commit: { message: "x" } });
  if (p.includes("/contents/")) {
    return json({ encoding: "base64", content: Buffer.from('const password = "hunter2x";').toString("base64") });
  }
  return json({ message: "Not Found" }, 404);
};
