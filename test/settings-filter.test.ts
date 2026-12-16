import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractPackageSources, isSelfPackageEntry, mergeSettingsOnPull, stripSettingsNoise,
} from "../src/settings-filter.ts";
import { DEFAULT_SETTINGS_IGNORE_KEYS as ignoreKeys } from "../src/store.ts";

test("noise filtering removes top-level ignored keys and packages, and formats JSON", () => {
  const keep = { theme: "dark", nested: { lastChangelogVersion: "1", packages: ["nested"] } };
  const raw = JSON.stringify({
    ...keep,
    packages: ["npm:example"],
    lastChangelogVersion: "2",
    radiusIntroShown: false,
    extensionChangelogVersions: {},
  });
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

test("pull restores local machine keys and preserves all local packages without importing remote packages", () => {
  const self = { source: "npm:@rogeecn/pi-sync", extensions: ["./src/index.ts"] };
  const local = {
    theme: "local", packages: [self, "npm:local-only"], lastChangelogVersion: "1",
    extensionChangelogVersions: { example: "1" }, radiusIntroShown: false,
  };
  const remote = { theme: "remote", packages: ["npm:legacy-remote"], lastChangelogVersion: "2" };
  const result = mergeSettingsOnPull(JSON.stringify(local), JSON.stringify(remote), ignoreKeys);
  assert.deepEqual(JSON.parse(result), { ...local, theme: "remote" });
});

test("pull omits remote packages when local settings are absent or have no packages", () => {
  assert.equal(mergeSettingsOnPull(null, '{"theme":"dark","packages":["npm:legacy"]}', ignoreKeys), '{\n  "theme": "dark"\n}\n');
  assert.equal(mergeSettingsOnPull('{"theme":"local"}', '{"theme":"dark","packages":["npm:legacy"]}', ignoreKeys), '{\n  "theme": "dark"\n}\n');
});

test("package source extraction trims, deduplicates, and sorts valid sources", () => {
  const settings = { packages: [" npm:z ", { source: "npm:a" }, "npm:z", null, {}, { source: 1 }, " "] };
  assert.deepEqual(extractPackageSources(JSON.stringify(settings)), ["npm:a", "npm:z"]);
  assert.deepEqual(extractPackageSources(null), []);
  assert.deepEqual(extractPackageSources('{"packages":{}}'), []);
});
