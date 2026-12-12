const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { File } = require("node:buffer");
const { createContext, runInContext } = require("node:vm");
const test = require("node:test");

function dashboard() {
  const listeners = {};
  const context = createContext({
    console, structuredClone, AbortSignal, Blob,
    localStorage: { getItem() { return null; } },
    window: { location: { protocol: "file:" } },
    document: { getElementById() { return { addEventListener() {} }; }, addEventListener(event, listener) { listeners[event] = listener; } },
  });
  runInContext(readFileSync(require.resolve("../source/app.js"), "utf8"), context);
  runInContext(`currentUser={id:"owner",demo:false};
    hostedServers=[{id:"fixture",name:"Fixture",address:"fixture.example.invalid",vcpus:4,ramMb:4096,diskGb:32}];
    hostedServersLoaded=true;`, context);
  let modal;
  const requests = [];
  context.openModal = options => { modal = options; };
  context.closeModal = context.setPage = context.showToast = () => {};
  context.loadHostedServers = async () => {};
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, async json() { return { status: "queued" }; } };
  };
  context.deleteHostedServerModal("fixture");
  return { context, requests, modal, listeners };
}
test("ZIP rows offer an unzip dialog that submits the chosen conflict policy", async () => {
  const { context, listeners } = dashboard();
  const elements = { "live-file-rows": {}, "live-directory": {}, "files-error": {} };
  const requests = [];
  let modal;
  context.document.getElementById = id => elements[id];
  context.openModal = options => { modal = options; };
  context.managementApi = async (url, options) => {
    requests.push({ url, options });
    return url.startsWith("/files?") ? { entries: [
      { name: "world.zip", type: "file", size: 500 * 1024 * 1024, modified: 0 },
      { name: "other.txt", type: "file", size: 20, modified: 0 },
    ] } : { updated: true };
  };
  runInContext('activePage="files"; consoleGeneration=5; selectedHostedServerId="fixture"; currentDirectory="/";', context);
  await context.loadLiveFiles(5);
  assert.match(elements["live-file-rows"].innerHTML, /Download<\/a><button[^>]*data-action="live-file-unzip"[^>]*>Unzip<\/button>/);
  assert.equal((elements["live-file-rows"].innerHTML.match(/data-action="live-file-unzip"/g) || []).length, 1);
  const control = { dataset: { action: "live-file-unzip", path: "/world.zip" }, disabled: false };
  listeners.click({ target: { closest: selector => selector === "[data-action]" ? control : null } });
  assert.match(modal.subtitle, /server root/);
  assert.match(modal.content, /merged with existing folders/);
  assert.match(modal.content, /Skip matching files/);
  assert.match(modal.content, /Overwrite matching files/);
  await modal.onSubmit(new Map([["conflict", "overwrite"]]));
  const request = requests.find(item => item.options.method === "POST");
  assert.equal(request.options.body.operation, "unzip");
  assert.equal(request.options.body.path, "/world.zip");
  assert.equal(request.options.body.conflict, "overwrite");
});
test("large ZIP uploads use bounded chunks and reject files above 1 GiB", async () => {
  const { context } = dashboard();
  const requests = [], errors = [], slices = [];
  let total = 500 * 1024 * 1024;
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.loadLiveFiles = async () => {};
  context.liveError = error => errors.push(error.message);
  context.managementApi = async (url, options) => {
    requests.push({ url, options });
    if (url === "/files/uploads") return { id: options.body.requestId, offset: 0 };
    const offset = Number(new URLSearchParams(url.split("?")[1]).get("offset"));
    return { id: "12345678-1234-4123-8123-123456789abc", offset: offset + options.body.size,
      complete: offset + options.body.size === total };
  };
  runInContext('activePage="files"; consoleGeneration=5; selectedHostedServerId="fixture"; currentDirectory="/"; currentFiles=[];', context);
  const file = { name: "modpack.ZIP", size: total,
    slice(start, end) { slices.push([start, end]); return { size: end - start }; } };
  await context.uploadLiveFiles([file]);
  assert.equal(requests[0].options.body.size, file.size);
  assert.equal(slices[0][0], 0);
  assert.equal(slices.at(-1)[1], file.size);
  assert.ok(slices.every(([start, end], index) => end - start <= 16000000 && (!index || slices[index - 1][1] === start)));
  assert.equal(errors.length, 0);
  slices.length = 0;
  total = 1024 ** 3;
  file.size = total;
  await context.uploadLiveFiles([file]);
  assert.equal(slices.at(-1)[1], total);
  assert.equal(errors.length, 0);
  await context.uploadLiveFiles([{ name: "too-big.zip", size: 1024 ** 3 + 1 }]);
  assert.match(errors[0], /1 GiB/);
});
test("a failed ZIP chunk cancels the staged upload and surfaces the failure", async () => {
  const { context } = dashboard();
  const requests = [], errors = [];
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.loadLiveFiles = async () => {};
  context.liveError = error => errors.push(error.message);
  context.managementApi = async (url, options) => {
    requests.push({ url, options });
    if (url === "/files/uploads") return { id: options.body.requestId, offset: 0 };
    if (options.method === "DELETE") return { cancelled: true };
    throw new Error("Chunk failed");
  };
  runInContext('activePage="files"; consoleGeneration=5; selectedHostedServerId="fixture"; currentDirectory="/"; currentFiles=[];', context);
  await context.uploadLiveFiles([{ name: "large.zip", size: 100 * 1024 * 1024, slice: () => ({}) }]);
  assert.equal(requests.at(-1).options.method, "DELETE");
  assert.match(errors[0], /Chunk failed.*cancelled/);
});
test("streamed unzip errors are shown instead of reporting success", async () => {
  const { context } = dashboard();
  const errors = [], button = { disabled: false };
  context.managementApi = async () => ({ operationError: "ZIP checksum failed.", status: 400 });
  context.liveError = error => errors.push(error.message);
  runInContext('activePage="files"; consoleGeneration=5; selectedHostedServerId="fixture";', context);
  await context.liveFileOperation("unzip", "/world.zip", undefined, button, "skip");
  assert.deepEqual(errors, ["ZIP checksum failed."]);
  assert.equal(button.disabled, false);
});
test("live deletion dialog is globally callable and submits only an exact, same-account confirmation", async () => {
  const { context, requests, modal } = dashboard();
  assert.ok(modal.content.includes("No backup is created."));
  await assert.rejects(modal.onSubmit(new Map([["confirmAddress", "wrong"]])), /full server address/);
  assert.equal(requests.length, 0);
  await modal.onSubmit(new Map([["confirmAddress", "fixture.example.invalid"]]));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/hosting/servers/fixture");
  assert.equal(requests[0].options.method, "DELETE");
  assert.equal(requests[0].options.headers["X-Blockhost-Request"], "delete");
  assert.equal(JSON.parse(requests[0].options.body).confirmAddress, "fixture.example.invalid");
  runInContext('currentUser={id:"another-account",demo:false};', context);
  await assert.rejects(modal.onSubmit(new Map([["confirmAddress", "fixture.example.invalid"]])), /sign-in changed/);
  assert.equal(requests.length, 1);
});
test("deleting cards hide management actions and failed cleanup exposes retry", () => {
  const { context } = dashboard();
  runInContext('hostedServers[0].deletionStatus="queued";', context);
  const deleting = context.renderHostedServers();
  assert.ok(deleting.includes("Management access revoked."));
  for (const action of ["hosted-files", "hosted-settings", "hosted-console"]) assert.ok(!deleting.includes(`data-action="${action}"`));
  assert.ok(deleting.includes('data-action="hosted-delete" data-id="fixture" disabled'));
  runInContext('hostedServers[0].deletionStatus="failed";', context);
  assert.ok(context.renderHostedServers().includes("Retry deletion"));
});
test("clear notifications submits only visible finished operations and keeps active progress", async () => {
  const { context } = dashboard();
  const element = { innerHTML: "", textContent: "" };
  const requests = [];
  context.document.getElementById = () => element;
  context.window.setTimeout = () => 1;
  context.window.clearTimeout = () => {};
  runInContext('activePage="logs"; consoleGeneration=5;', context);
  const version = "2026-11-30T01:02:03.123456Z";
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/jobs")) return { ok: true, json: async () => [
      { id: "finished", name: "Finished", hostname: "finished.example", status: "failed", stage: "Failed", noticeVersion: version },
      { id: "active", name: "Active", hostname: "active.example", status: "running", stage: "Starting", noticeVersion: version },
    ] };
    if (url.endsWith("/deletions")) return { ok: true, json: async () => [
      { id: "cleared", name: "Cleared", hostname: "cleared.example", status: "completed", stage: "Done", noticeCleared: true, noticeVersion: version },
    ] };
    return { ok: true, json: async () => ({ ok: true }) };
  };
  await context.pollProvisioningJobs(5);
  assert.ok(element.innerHTML.includes("Clear notifications"));
  assert.ok(element.innerHTML.includes("Active"));
  assert.ok(!element.innerHTML.includes("Cleared"));
  await context.clearOperationNotices({ disabled: false });
  const clear = requests.find(request => request.url.endsWith("/notifications/clear"));
  assert.deepEqual(JSON.parse(clear.options.body).items, [{ kind: "creation", id: "finished", version }]);
});
test("operation notifications are confined to Logs, not hosted server cards", () => {
  const { context } = dashboard();
  for (const page of ["overview", "servers"]) {
    runInContext(`activePage="${page}"`, context);
    assert.ok(!context.renderHostedServers().includes("provisioning-jobs"));
  }
  assert.ok(context.renderLogs().includes('id="provisioning-jobs"'));
  const html = readFileSync(require.resolve("../source/index.html"), "utf8");
  assert.ok(html.indexOf('data-page="logs"') > html.indexOf('data-page="plans"'));
});
test("Modrinth projects are escaped and installed only after confirming the restart", async () => {
  const { context } = dashboard();
  const output = { innerHTML: "" };
  const requests = [];
  context.document.getElementById = id => id === "modrinth-results" ? output : { hidden: true };
  context.window.confirm = () => false;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, headers: { get: () => "application/json" }, json: async () => ({
      projects: [{ id: "AbCd1234", title: '<script>"x"</script>', description: "<img>", author: "author", downloads: 10 }],
      page: 1, pageSize: 20, total: 1,
    }) };
  };
  runInContext('activePage="plugins"; consoleGeneration=5; selectedHostedServerId="fixture";', context);
  await context.loadModrinthProjects(5, "world edit");
  assert.ok(requests[0].url.includes("query=world%20edit"));
  assert.ok(output.innerHTML.includes("&lt;script&gt;"));
  assert.ok(!output.innerHTML.includes("<script>"));
  await context.installModrinthProject({ dataset: { id: "AbCd1234", title: "Test" }, disabled: false });
  assert.equal(requests.length, 1);
});
test("Modrinth pagination preserves submitted searches, resets on submit, and ignores stale responses", async () => {
  const { context, listeners } = dashboard();
  const output = { innerHTML: "" }, input = { value: "" }, requests = [];
  context.document.getElementById = id => id === "modrinth-results" ? output : input;
  context.fetch = url => new Promise(resolve => requests.push({ url, resolve }));
  const respond = (index, page, title) => requests[index].resolve({
    ok: true, headers: { get: () => "application/json" },
    json: async () => ({ projects: [{ id: "AbCd1234", title, description: "", author: "", downloads: 10 }],
      page, pageSize: 20, total: 2000 }),
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  runInContext('activePage="plugins"; consoleGeneration=5; selectedHostedServerId="fixture";', context);
  const initial = context.loadModrinthProjects(5, 'query " <test>', 50);
  respond(0, 50, "First");
  await initial;
  assert.ok(output.innerHTML.includes('data-query="query &quot; &lt;test&gt;"'));
  assert.ok(output.innerHTML.includes('data-page-number="50"'));
  assert.ok(output.innerHTML.includes("Page 50 of 100"));
  assert.ok((output.innerHTML.match(/data-action="modrinth-page"/g) || []).length <= 7);
  input.value = "unsent edit";
  const control = { dataset: { action: "modrinth-page", pageNumber: "51", query: 'query " <test>' } };
  listeners.click({ target: { closest(selector) { return selector === "[data-action]" ? control : null; } } });
  assert.equal(input.value, 'query " <test>');
  assert.ok(requests[1].url.includes("page=51"));
  assert.ok(requests[1].url.includes("query=query%20%22%20%3Ctest%3E"));
  input.value = "new search";
  listeners.submit({ target: { id: "modrinth-search-form" }, preventDefault() {} });
  assert.ok(requests[2].url.includes("query=new%20search&page=1"));
  respond(2, 1, "New result");
  await tick();
  respond(1, 51, "Stale result");
  await tick();
  assert.ok(output.innerHTML.includes("New result"));
  assert.ok(!output.innerHTML.includes("Stale result"));
  assert.ok(output.innerHTML.includes('data-page-number="0" data-query="new search" disabled'));
});
test("installed JARs are escaped, checked, and require confirmation before removal", async () => {
  const { context } = dashboard(), output = { innerHTML: "" }, status = { textContent: "", innerHTML: "" };
  const requests = [], confirms = [];
  context.document.getElementById = id => id === "installed-jar-results" ? output : status;
  context.window.confirm = message => { confirms.push(message); return false; };
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    const body = url.endsWith("/installed") ? { jars: [{ directory: "plugins", filename: '<bad "name>.jar', size: 12, modified: 1 }] } :
      { matched: true, hash: "a".repeat(128), updateHash: "b".repeat(128), installedVersion: "1", updateVersion: "2" };
    return { ok: true, headers: { get: () => "application/json" }, json: async () => body };
  };
  runInContext('activePage="plugins"; consoleGeneration=5; selectedHostedServerId="fixture";', context);
  await context.loadInstalledJars(5);
  assert.ok(output.innerHTML.includes("&lt;bad &quot;name&gt;.jar"));
  const button = { dataset: { directory: "plugins", filename: '<bad "name>.jar', size: "12", modified: "1", row: "0" }, disabled: false };
  await context.checkInstalledJar(button);
  assert.ok(status.innerHTML.includes('data-action="installed-update"'));
  assert.ok(status.innerHTML.includes("&lt;bad &quot;name&gt;.jar"));
  await context.manageInstalledJar(button, "remove");
  assert.equal(requests.length, 2);
  assert.ok(confirms[0].includes("permanently removed without a backup"));
});
test("live creation sends the chosen available server JAR", async () => {
  const { context } = dashboard();
  const modals = [], requests = [];
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.openModal = options => { modals.push(options); };
  context.document.getElementById = () => ({ isConnected: true });
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => url.endsWith("/config") ?
      { enabled: true, workerReady: true, domain: "example.invalid", version: "26.3",
        softwareOptions: ["Paper", "Purpur", "Vanilla", "Forge", "Spigot"], plan: { name: "Test", maxServers: 2, maxVcpus: 4, maxRamMb: 4096, maxDiskGb: 32 } } :
      { status: "queued" } };
  };
  await context.createServerModal();
  const modal = modals[1];
  assert.ok(modal.content.includes('value="Paper"'));
  assert.ok(modal.content.includes('value="Purpur"'));
  assert.ok(modal.content.includes('value="Vanilla"'));
  assert.ok(modal.content.includes('value="Forge"'));
  assert.ok(modal.content.includes('value="Spigot"'));
  await modal.onSubmit(new Map([["name", "Test"], ["slug", "test-server"], ["vcpus", "4"],
    ["ramMb", "4096"], ["diskGb", "32"], ["software", "Purpur"], ["eulaAccepted", "on"]]));
  assert.equal(JSON.parse(requests[1].options.body).software, "Purpur");
  assert.equal(JSON.parse(requests[1].options.body).version, "26.3");
});
test("custom creation uploads bounded chunks before queuing the server", async () => {
  const { context } = dashboard(), modals = [], requests = [];
  let uploaded = 0, changeAccountAfterChunk = true;
  context.File = File;
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.openModal = options => { modals.push(options); };
  let onSoftwareChange;
  const elements = {
    "server-software": { value: "Paper", addEventListener(_event, listener) { onSoftwareChange = listener; } },
    "custom-jar-fields": { style: {} },
    "custom-jar": { required: false },
    "custom-upload-status": {}, "custom-upload-progress": { removeAttribute() {} },
  };
  context.document.getElementById = id => elements[id] || { isConnected: true };
  const id = "22345678-1234-4123-8123-123456789abc";
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/config")) return { ok: true, json: async () => ({ enabled: true, workerReady: true,
      domain: "example.invalid", version: "26.3", softwareOptions: ["Paper", "Custom"],
      plan: { name: "Test", maxServers: 2, maxVcpus: 4, maxRamMb: 4096, maxDiskGb: 32 } }) };
    if (url.endsWith("/custom-uploads")) return { ok: true, json: async () => ({ id, offset: uploaded, ready: uploaded === 16000001 }) };
    if (url.includes("/custom-uploads/")) {
      const offset = Number(new URL("http://localhost" + url).searchParams.get("offset")) + options.body.size;
      uploaded = offset;
      if (changeAccountAfterChunk) {
        changeAccountAfterChunk = false;
        runInContext('currentUser={id:"another-account",demo:false};', context);
      }
      return { ok: true, json: async () => ({ id, offset, ready: offset === 16000001 }) };
    }
    return { ok: true, json: async () => ({ status: "queued" }) };
  };
  await context.createServerModal();
  const modal = modals[1];
  assert.ok(modal.content.includes("authentication are your responsibility"));
  assert.equal(elements["custom-jar-fields"].style.display, "none");
  assert.equal(elements["custom-jar"].required, false);
  elements["server-software"].value = "Custom";
  onSoftwareChange();
  assert.equal(elements["custom-jar-fields"].style.display, "");
  assert.equal(elements["custom-jar"].required, true);
  const file = new File([new Uint8Array(16000001)], "custom.jar");
  const form = new Map([["name", "Test"], ["slug", "custom-server"], ["vcpus", "4"],
    ["ramMb", "4096"], ["diskGb", "32"], ["software", "Custom"], ["customJar", file], ["eulaAccepted", "on"]]);
  runInContext('currentUser={id:"another-account",demo:false};', context);
  await assert.rejects(modal.onSubmit(form), /sign-in changed/);
  assert.equal(requests.length, 1);
  runInContext('currentUser={id:"owner",demo:false};', context);
  await assert.rejects(modal.onSubmit(form), /sign-in changed/);
  assert.equal(requests.filter(request => request.url.includes("/custom-uploads/")).length, 1);
  assert.ok(!requests.some(request => request.url.endsWith("/jobs")));
  runInContext('currentUser={id:"owner",demo:false};', context);
  await modal.onSubmit(form);
  const chunks = requests.filter(request => request.url.includes("/custom-uploads/"));
  assert.deepEqual(chunks.map(request => request.options.body.size), [16000000, 1]);
  const job = requests.find(request => request.url.endsWith("/jobs"));
  assert.equal(JSON.parse(job.options.body).customUploadId, id);
});

test("custom ZIP creation uploads before offering the JAR selection and queues that choice", async () => {
  const { context } = dashboard(), modals = [], requests = [];
  context.File = File;
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.openModal = options => { modals.push(options); };
  let onSoftwareChange, uploaded = 0;
  const elements = {
    "server-software": { value: "Paper", addEventListener(_event, listener) { onSoftwareChange = listener; } },
    "custom-jar-fields": { style: {} }, "custom-jar": {}, "custom-file-label": {},
    "custom-upload-status": {}, "custom-upload-progress": { removeAttribute() {} },
    "custom-zip-choice": {}, "custom-zip-jar": {},
  };
  context.document.getElementById = id => elements[id] || { isConnected: true };
  const id = "22345678-1234-4123-8123-123456789abc";
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/config")) return { ok: true, json: async () => ({ enabled: true, workerReady: true,
      domain: "example.invalid", version: "26.3", softwareOptions: ["Paper", "Custom", "CustomZip"],
      plan: { name: "Test", maxServers: 2, maxVcpus: 4, maxRamMb: 4096, maxDiskGb: 32 } }) };
    if (url.endsWith("/custom-uploads")) return { ok: true, json: async () => ({ id, offset: uploaded, ready: uploaded === 3 }) };
    if (url.endsWith("/jars")) return { ok: true, json: async () => ({ jars: ["pack/server.jar", "pack/mods/mod.jar"] }) };
    if (url.includes("/custom-uploads/")) {
      uploaded = Number(new URL("http://localhost" + url).searchParams.get("offset")) + options.body.size;
      return { ok: true, json: async () => ({ id, offset: uploaded, ready: true }) };
    }
    return { ok: true, json: async () => ({ status: "queued" }) };
  };
  await context.createServerModal();
  const modal = modals[1];
  elements["server-software"].value = "CustomZip"; onSoftwareChange();
  assert.equal(elements["custom-jar"].accept, ".zip");
  const form = new Map([["name", "Test"], ["slug", "custom-server"], ["vcpus", "4"], ["ramMb", "4096"], ["diskGb", "32"],
    ["software", "CustomZip"], ["customJar", new File(["zip"], "server.zip")], ["eulaAccepted", "on"]]);
  await modal.onSubmit(form);
  assert.match(elements["custom-zip-jar"].innerHTML, /pack\/server\.jar/);
  assert.equal(elements["custom-zip-choice"].hidden, false);
  assert.equal(requests.some(item => item.url.endsWith("/jobs")), false);
  form.set("customJarEntry", "pack/server.jar");
  await modal.onSubmit(form);
  const body = JSON.parse(requests.find(item => item.url.endsWith("/jobs")).options.body);
  assert.equal(body.customUploadId, id);
  assert.equal(body.customJarEntry, "pack/server.jar");
});

test("custom ZIP progress shows preparation, acknowledged chunks, retry and JAR selection", async () => {
  const { context } = dashboard(), modals = [], requests = [], snapshots = [];
  context.File = File;
  context.crypto = { randomUUID: () => "12345678-1234-4123-8123-123456789abc" };
  context.openModal = options => { modals.push(options); };
  const progress = { hidden: true, removeAttribute() { delete this.value; } };
  const status = { hidden: true };
  const elements = {
    "server-software": { value: "CustomZip", addEventListener() {} },
    "custom-jar-fields": { style: {} }, "custom-jar": {}, "custom-file-label": {},
    "custom-upload-status": status, "custom-upload-progress": progress,
    "custom-zip-choice": {}, "custom-zip-jar": {},
  };
  context.document.getElementById = id => elements[id] || { isConnected: true };
  const id = "22345678-1234-4123-8123-123456789abc", size = 32000000;
  let uploaded = 0, failChunk = true;
  context.fetch = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/config")) return { ok: true, json: async () => ({ enabled: true, workerReady: true,
      domain: "example.invalid", version: "26.3", softwareOptions: ["Custom", "CustomZip"],
      plan: { name: "Test", maxServers: 2, maxVcpus: 4, maxRamMb: 4096, maxDiskGb: 32 } }) };
    snapshots.push({ url, text: status.textContent, value: progress.value, hidden: progress.hidden });
    if (url.endsWith("/custom-uploads")) return { ok: true, json: async () => ({ id, offset: uploaded, ready: uploaded === size }) };
    if (url.endsWith("/jars")) return { ok: true, json: async () => ({ jars: ["server.jar"] }) };
    if (url.includes("/custom-uploads/")) {
      if (uploaded && failChunk) { failChunk = false; throw new Error("Connection lost"); }
      uploaded += options.body.size;
      return { ok: true, json: async () => ({ id, offset: uploaded, ready: uploaded === size }) };
    }
    return { ok: false, status: 503, json: async () => ({ error: "Queue unavailable" }) };
  };
  await context.createServerModal();
  const modal = modals[1];
  assert.match(modal.content, /<progress id="custom-upload-progress"/);
  const form = new Map([["name", "Test"], ["slug", "custom-server"], ["vcpus", "4"], ["ramMb", "4096"], ["diskGb", "32"],
    ["software", "CustomZip"], ["customJar", new File([new Uint8Array(size)], "server.zip")], ["eulaAccepted", "on"]]);
  await assert.rejects(modal.onSubmit(form), /Connection lost/);
  assert.match(snapshots[0].text, /Preparing ZIP upload/);
  assert.equal(snapshots[0].hidden, false);
  assert.equal(snapshots[0].value, undefined);
  assert.match(snapshots[1].text, /0%/);
  assert.equal(snapshots[1].value, 0);
  assert.match(snapshots[2].text, /50% .* of /);
  assert.equal(snapshots[2].value, 50);
  assert.match(status.textContent, /Connection lost.*Retry in this form/);
  assert.equal(requests.some(item => item.url.endsWith("/jobs")), false);
  await modal.onSubmit(form);
  const resumedChunk = snapshots.find((item, index) => index > 2 && item.url.includes("?offset=16000000"));
  assert.equal(resumedChunk.value, 50);
  assert.match(resumedChunk.text, /50%/);
  assert.equal(progress.value, 100);
  assert.match(status.textContent, /Choose the server JAR.*Create server again/);
  assert.equal(requests.some(item => item.url.endsWith("/jobs")), false);
  form.set("customJarEntry", "server.jar");
  await assert.rejects(modal.onSubmit(form), /Queue unavailable/);
  assert.match(status.textContent, /Server creation was not confirmed.*Queue unavailable/);
});
