import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractPackageSources, isSelfPackageEntry, mergeSettingsOnPull, stripSettingsNoise,
} from "../src/settings-filter.ts";
import { DEFAULT_SETTINGS_IGNORE_KEYS as ignoreKeys } from "../src/store.ts";

test("noise filtering removes only top-level ignored keys and formats JSON", () => {
  const keep = { theme: "dark", nested: { lastChangelogVersion: "1" } };
  const raw = JSON.stringify({ ...keep, lastChangelogVersion: "2", radiusIntroShown: false, extensionChangelogVersions: {} });
  assert.equal(stripSettingsNoise(raw, ignoreKeys), JSON.stringify(keep, null, 2) + "\n");
  assert.equal(stripSettingsNoise(raw, ["theme"]).includes('"theme"'), false);
});

test("invalid or non-object settings pass through unchanged", () => {
  for (const raw of ["", "{bad JSON", "[1]", "null", "true", '"string"']) {
    assert.equal(stripSettingsNoise(raw, ignoreKeys), raw);
    assert.equal(mergeSettingsOnPull('{"radiusIntroShown":true}', raw, ignoreKeys), raw);
    assert.equal(mergeSettingsOnPull(raw, '{"theme":1}', ignoreKeys), '{\n  "theme": 1\n}\n');
    assert.deepEqual(extractPackageSources(raw), []);
  }
});

test("self-package detection covers npm, git, local checkout, and hinted sources", () => {
  for (const source of ["@rogeecn/pi-sync", "npm:@rogeecn/pi-sync@0.1.0", "git:github.com/rogeecn/pi-sync.git", "../pi-sync", "/workspace/pi-sync/", "C:\\src\\pi-sync"]) {
    assert.ok(isSelfPackageEntry(source), source);
    assert.ok(isSelfPackageEntry({ source }), source);
  }
  for (const entry of [null, 3, {}, { source: false }, "npm:@rogeecn/pi-sync-extra", "npm:@other/pi-sync", "git:github.com/other/pi-sync", "./pi-sync/child"]) {
    assert.equal(isSelfPackageEntry(entry), false);
  }
  assert.ok(isSelfPackageEntry({ source: "/work/renamed" }, ["/work/renamed"]));
});

test("pull restores local machine keys and preserves the complete self-package object", () => {
  const self = { source: "npm:@rogeecn/pi-sync", extensions: ["./src/index.ts"] };
  const local = {
    theme: "local", packages: [self, "npm:other"], lastChangelogVersion: "1",
    extensionChangelogVersions: { example: "1" }, radiusIntroShown: false,
  };
  const remote = { theme: "remote", packages: ["npm:remote"], lastChangelogVersion: "2" };
  const result = mergeSettingsOnPull(JSON.stringify(local), JSON.stringify(remote), ignoreKeys);
  assert.equal(result, JSON.stringify({ ...local, theme: "remote", packages: ["npm:remote", self] }, null, 2) + "\n");
});

test("pull keeps remote self entry without duplication across different source forms", () => {
  const local = JSON.stringify({ packages: ["/work/pi-sync"] });
  const remote = { packages: [{ source: "npm:@rogeecn/pi-sync@latest" }, "npm:example"] };
  const result = mergeSettingsOnPull(local, JSON.stringify(remote), ignoreKeys);
  assert.deepEqual(JSON.parse(result), remote);
});

test("pull handles missing packages, absent local settings, and custom self hints", () => {
  const local = JSON.stringify({ packages: ["/work/renamed"] });
  assert.equal(mergeSettingsOnPull(null, "{}", ignoreKeys), "{}\n");
  assert.equal(mergeSettingsOnPull(local, "{}", ignoreKeys), "{}\n");
  const hints = ["/work/renamed"];
  const result = mergeSettingsOnPull(local, "{}", ignoreKeys, hints);
  assert.deepEqual(JSON.parse(result), JSON.parse(local));
  assert.equal(mergeSettingsOnPull(local, result, ignoreKeys, hints), result);
});

test("package source extraction trims, deduplicates, and sorts valid sources", () => {
  const settings = { packages: [" npm:z ", { source: "npm:a" }, "npm:z", null, {}, { source: 1 }, " "] };
  assert.deepEqual(extractPackageSources(JSON.stringify(settings)), ["npm:a", "npm:z"]);
  assert.deepEqual(extractPackageSources(null), []);
  assert.deepEqual(extractPackageSources('{"packages":{}}'), []);
});
