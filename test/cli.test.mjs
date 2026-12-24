import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "cli.mjs");
const D = (c) => `sha256:${c.repeat(64)}`;

const baseEnv = (dir, extra = {}) => ({
	PATH: process.env.PATH,
	SystemRoot: process.env.SystemRoot,
	RUNNER_TEMP: dir,
	GITHUB_OUTPUT: join(dir, "out.txt"),
	GITHUB_SHA: "3f9c2a1e5b7d9c0a1b2c3d4e5f60718293a4b5c6",
	GITHUB_REF: "refs/heads/dev",
	GITHUB_RUN_ID: "123",
	GITHUB_RUN_ATTEMPT: "1",
	GITHUB_EVENT_NAME: "push",
	INPUT_REGISTRY_READY: "false",
	INPUT_ENVIRONMENT: "development",
	INPUT_SERVICE: "web",
	INPUT_EXISTING_IMAGE: `registry.devino.ca/voicelabs/web@${D("e")}`,
	...extra,
});

const withDir = (fn) => {
	const dir = mkdtempSync(join(tmpdir(), "dokploy-release-"));
	try {
		writeFileSync(join(dir, "out.txt"), "");
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
};

test("manifest writes the file and the outputs", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], { env: baseEnv(dir), encoding: "utf8" });
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const manifest = JSON.parse(readFileSync(join(dir, "dokploy-release", "dokploy-release.json"), "utf8"));
		assert.equal(manifest.release.id, "gh-123.1");
		const out = readFileSync(join(dir, "out.txt"), "utf8");
		assert.match(out, /^path=.*dokploy-release\.json$/m);
		assert.match(out, /^release-id=gh-123\.1$/m);
		assert.match(out, /^published=true$/m);
	}));

test("manifest also prints the manifest as one letters-only marker line for Dokploy to read from the job log", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], { env: baseEnv(dir), encoding: "utf8" });
		assert.equal(result.status, 0, result.stdout + result.stderr);
		const lines = result.stdout.split(/\r?\n/).filter((line) => line.startsWith("dokploy-release/v1 "));
		assert.equal(lines.length, 1);
		const encoded = lines[0].slice("dokploy-release/v1 ".length);
		assert.match(encoded, /^[g-v]+$/);
		const bytes = Buffer.alloc(encoded.length / 2);
		for (let i = 0; i < bytes.length; i += 1) {
			bytes[i] = ((encoded.charCodeAt(2 * i) - 103) << 4) | (encoded.charCodeAt(2 * i + 1) - 103);
		}
		const fromLog = JSON.parse(bytes.toString("utf8"));
		const fromFile = JSON.parse(readFileSync(join(dir, "dokploy-release", "dokploy-release.json"), "utf8"));
		assert.deepEqual(fromLog, fromFile);
		assert.ok(!result.stdout.includes("::dokploy-release::"));
	}));

test("a bad input fails the step when the release is pulled", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { INPUT_EXISTING_IMAGE: "ghcr.io/a/b/web:latest", INPUT_DELIVERY: "pull" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.match(result.stdout, /::error title=dokploy-release::/);
	}));

test("a bad input fails the step in push mode too", () =>
	withDir((dir) => {
		const bad = [
			{ INPUT_EXISTING_IMAGE: "ghcr.io/a/b/web:latest" },
			{ INPUT_SERVICE: "Web" },
			{ INPUT_COMPOSE: "../x.yml" },
			{ GITHUB_EVENT_NAME: "pull_request" },
			{ INPUT_MODE: "build" },
		];
		for (const extra of bad) {
			const result = spawnSync("node", [cli, "manifest"], {
				env: baseEnv(dir, { INPUT_DELIVERY: "push", ...extra }),
				encoding: "utf8",
			});
			assert.equal(result.status, 1, JSON.stringify(extra) + result.stdout);
			assert.match(result.stdout, /::error title=dokploy-release::/);
		}
	}));

test("deploy without a manifest file fails in both delivery modes", () =>
	withDir((dir) => {
		for (const delivery of ["pull", "push"]) {
			const result = spawnSync("node", [cli, "deploy"], {
				env: baseEnv(dir, { INPUT_DELIVERY: delivery }),
				encoding: "utf8",
			});
			assert.equal(result.status, 1, delivery);
		}
	}));

test("an API failure of the Deployment call fails a pulled release and only warns a pushed one", () =>
	withDir((dir) => {
		const made = spawnSync("node", [cli, "manifest"], { env: baseEnv(dir), encoding: "utf8" });
		assert.equal(made.status, 0, made.stdout + made.stderr);
		// An unreachable API address: a connection error on every attempt, no real request leaves the machine.
		const unreachable = (delivery) =>
			spawnSync("node", [cli, "deploy"], {
				env: baseEnv(dir, {
					INPUT_DELIVERY: delivery,
					GITHUB_TOKEN: "t",
					GITHUB_REPOSITORY: "a/b",
					GITHUB_API_URL: "http://127.0.0.1:1",
				}),
				encoding: "utf8",
				timeout: 30000,
			});
		const pulled = unreachable("pull");
		assert.equal(pulled.status, 1, pulled.stdout);
		assert.match(pulled.stdout, /::error title=dokploy-release::Could not create the GitHub Deployment/);
		const pushed = unreachable("push");
		assert.equal(pushed.status, 0, pushed.stdout);
		assert.match(pushed.stdout, /::warning title=dokploy-release::Could not create the GitHub Deployment/);
	}));

test("manifest refuses an upload-artifact value that is neither true nor false", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { INPUT_UPLOAD_ARTIFACT: "flase" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.match(result.stdout, /upload-artifact must be "true" or "false"/);
	}));

test("manifest accepts upload-artifact false and still prints the log marker", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { INPUT_UPLOAD_ARTIFACT: "false" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 0);
		assert.match(result.stdout, /^dokploy-release\/v1 [g-v]+$/m);
	}));

test("manifest with the probe on fails before writing anything when the registry never answers, naming the image", () =>
	withDir((dir) => {
		const image = `localhost:1/acme/web@${D("e")}`;
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, {
				INPUT_REGISTRY_READY: "true",
				INPUT_REGISTRY_READY_TIMEOUT: "0",
				INPUT_REGISTRY_READY_TOKEN: "super-secret-token",
				INPUT_EXISTING_IMAGE: image,
			}),
			encoding: "utf8",
		});
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stdout, /::add-mask::super-secret-token/);
		assert.match(result.stdout, /::error title=dokploy-release::.*localhost:1\/acme\/web@sha256:/);
		assert.equal(readFileSync(join(dir, "out.txt"), "utf8"), "");
		assert.ok(!result.stdout.replace("::add-mask::super-secret-token", "").includes("super-secret-token"));
	}));

test("manifest refuses a bad registry-ready value", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { INPUT_REGISTRY_READY: "maybe" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.match(result.stdout, /registry-ready must be "true" or "false"/);
	}));

test("delivery push: a probe timeout is a warning and the manifest is still written; pull fails", () => {
	const extra = {
		INPUT_REGISTRY_READY: "true",
		INPUT_REGISTRY_READY_TIMEOUT: "0",
		INPUT_EXISTING_IMAGE: `localhost:1/acme/web@${D("e")}`,
	};
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { ...extra, INPUT_DELIVERY: "push" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /::warning title=dokploy-release::.*localhost:1\/acme\/web@sha256:/);
		assert.match(readFileSync(join(dir, "out.txt"), "utf8"), /^published=true$/m);
	});
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, { ...extra, INPUT_DELIVERY: "pull" }),
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
	});
});

// A local registry that names a token endpoint on another site: the probe must not call it and the release must go on.
const runWithForeignRealm = async (delivery) => {
	const seen = [];
	const server = createServer((request, response) => {
		seen.push(request.url);
		response.writeHead(401, { "www-authenticate": 'Bearer realm="https://auth.other-site.invalid/token",service="registry"' });
		response.end();
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const dir = mkdtempSync(join(tmpdir(), "dokploy-release-"));
	try {
		writeFileSync(join(dir, "out.txt"), "");
		const env = baseEnv(dir, {
			INPUT_REGISTRY_READY: "true",
			INPUT_REGISTRY_READY_TIMEOUT: "0",
			INPUT_DELIVERY: delivery,
			INPUT_EXISTING_IMAGE: `127.0.0.1:${server.address().port}/acme/web@${D("e")}`,
		});
		const child = spawn("node", [cli, "manifest"], { env });
		let stdout = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		const status = await new Promise((resolve) => child.on("close", resolve));
		return { status, stdout, seen, out: readFileSync(join(dir, "out.txt"), "utf8") };
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
};

test("a registry whose token endpoint is on another site: the probe is skipped with a warning and the release is published, in both delivery modes", async () => {
	for (const delivery of ["pull", "push"]) {
		const result = await runWithForeignRealm(delivery);
		assert.equal(result.status, 0, `${delivery}: ${result.stdout}`);
		assert.match(result.stdout, /::warning title=dokploy-release::.*auth\.other-site\.invalid.*not called/, delivery);
		assert.match(result.out, /^published=true$/m, delivery);
		assert.deepEqual(result.seen, ["/v2/"], `${delivery}: the registry saw only the ping`);
	}
});

test("delivery push still fails on an ambiguous registry-ready-token (several registries, none named)", () =>
	withDir((dir) => {
		const result = spawnSync("node", [cli, "manifest"], {
			env: baseEnv(dir, {
				INPUT_REGISTRY_READY: "true",
				INPUT_REGISTRY_READY_TOKEN: "tok-123",
				INPUT_DELIVERY: "push",
				INPUT_SERVICES: "web\nworker",
				INPUT_SERVICE: "",
				INPUT_EXISTING_IMAGE: `web=ghcr.io/a/web@${D("e")}\nworker=registry.example.com/a/worker@${D("f")}`,
			}),
			encoding: "utf8",
		});
		assert.equal(result.status, 1, result.stdout);
		assert.match(result.stdout, /several registries/);
		assert.ok(!result.stdout.replace("::add-mask::tok-123", "").includes("tok-123"));
	}));
