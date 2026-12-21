// Offline test of syncDirectoryUsersToForms: a scheduled sync must not reset the choices stored on an existing
// Forms profile (home tab, language, favorites, editing right), and must still set them on a new profile.
// It runs the JavaScript of the sequence itself, read from its YAML, against a fake c8oforms_fs database.
// Run with: node --test tests/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SEQUENCE = path.join(__dirname, "..", "_c8oProject", "sequences", "syncDirectoryUsersToForms.yaml");
const yaml = fs.readFileSync(SEQUENCE, "utf8");
const USER_CHOICES = ["published_First", "language", "favorites", "editing_rights"];

// Returns the JavaScript of a SimpleStep: the quoted block scalar under "expression: |".
function stepExpression(stepName) {
    const lines = yaml.split("\n");
    const start = lines.findIndex((line) => line.includes("↓" + stepName + " ["));
    assert.notEqual(start, -1, "step " + stepName + " not found");
    const exprLine = lines.findIndex((line, index) => index > start && /^\s*expression: \|\s*$/.test(line));
    const indent = lines[exprLine + 1].match(/^ */)[0].length;
    const body = [];
    for (let i = exprLine + 1; i < lines.length; i++) {
        const line = lines[i];
        if (line.trim() !== "" && line.match(/^ */)[0].length < indent) {
            break;
        }
        body.push(line.substring(indent));
    }
    const quoted = body.join("\n").trim();
    assert.ok(quoted.startsWith("'") && quoted.endsWith("'"), stepName + " expression is not a quoted string");
    return quoted.slice(1, -1).replace(/''/g, "'");
}

// Returns the source of "var <name> = function(...) { ... };" declared in a step.
function functionSource(source, name) {
    const lines = source.split("\n");
    const start = lines.findIndex((line) => line.trim().startsWith("var " + name + " = function("));
    assert.notEqual(start, -1, "function " + name + " not found");
    const indent = lines[start].match(/^ */)[0];
    const end = lines.findIndex((line, index) => index > start && line === indent + "};");
    return lines.slice(start, end + 1).join("\n");
}

// Returns the source of the single-line "var <name> = ...;" declared in a step.
function lineSource(source, name) {
    const line = source.split("\n").find((l) => l.trim().startsWith("var " + name + " = "));
    assert.ok(line, "declaration " + name + " not found");
    return line;
}

const initStep = stepExpression("Init_Pagination");
const initSource = [
    functionSource(initStep, "normalizeOptionalText"),
    functionSource(initStep, "parseBoolean"),
    lineSource(initStep, "formsWriteErrors"),
    lineSource(initStep, "formsUserChoiceFields"),
    lineSource(initStep, "formsNewProfilesCount"),
    lineSource(initStep, "formsExistingProfilesCount"),
    lineSource(initStep, "formsProfileLookupErrors"),
    functionSource(initStep, "findExistingFormsProfileIds")
].join("\n");

// The document literal built for each directory user, as in the page preparation step.
const buildDocumentSource = (() => {
    const match = yaml.match(/userDocuments\.push\((\{[\s\S]*?\})\);/);
    assert.ok(match, "user document literal not found");
    return "(" + match[1] + ")";
})();

const normalizeStep = stepExpression("Normalize_Case_Sensitive_Identifiers");

// A fake c8oforms_fs, answering _all_docs with keys like CouchDB does.
function fakeFullSyncClient(database, options) {
    const calls = [];
    return {
        calls: calls,
        postAllDocs(db, query, keys) {
            const ids = JSON.parse(keys.toString());
            calls.push({ db: db, ids: ids });
            if (options.fail) {
                return JSON.stringify({ error: "unauthorized", reason: "simulated failure" });
            }
            return JSON.stringify({
                total_rows: Object.keys(database).length,
                rows: ids.map((id) => {
                    const doc = database[id];
                    if (!doc) {
                        return { key: id, error: "not_found" };
                    }
                    if (doc._deleted) {
                        return { id: id, key: id, value: { rev: doc._rev, deleted: true } };
                    }
                    return { id: id, key: id, value: { rev: doc._rev } };
                })
            });
        }
    };
}

// Runs the document building and the normalization step for one page of directory logins.
function runPage(logins, database, options) {
    options = options || {};
    const client = fakeFullSyncClient(database, options);
    const logs = [];
    const sandbox = {
        com: { twinsoft: { convertigo: { engine: { Engine: { theApp: { couchDbManager: { getFullSyncClient: () => client } } } } } } },
        java: { util: { HashMap: class { put() {} } } },
        org: { codehaus: { jettison: { json: { JSONArray: class { constructor(text) { this.text = text; } toString() { return this.text; } } } } } },
        log: { info() {}, warn() {}, error() {} },
        logUserSync: () => {},
        logUserSyncStatus: (level, message) => logs.push(level + ": " + message),
        hasAuthenticatedUser: () => false,
        findProtectedGroups: () => ({}),
        fullSyncGrpDelegationEnabled: false,
        casesensitive: options.casesensitive === undefined ? "true" : options.casesensitive,
        dryRunValue: options.dryRun === true,
        totalProcessedPages: 0,
        shouldWriteToFormsAny: false,
        shouldSyncReservedGroupsAny: false,
        formsWriteAttemptsCount: 0,
        formsWriteAttemptedDocumentsCount: 0,
        protectedGroupMappingsSkippedCount: 0,
        protectedGroupsSkipped: [],
        formsGroupPrefixValue: "C8Oreserved_",
        formsProviderValue: "ad",
        // Defaults of the formsFavorites, formsPublishedFirst, formsLanguage and formsEditingRights variables.
        formsFavoritesValue: "",
        formsPublishedFirstValue: true,
        formsLanguageValue: "fr",
        formsEditingRightsValue: true
    };
    vm.createContext(sandbox);
    vm.runInContext(initSource, sandbox);
    const userDocuments = [];
    const acls = [];
    for (const login of logins) {
        sandbox.groupName = "C8Oreserved_" + login;
        sandbox.mailValue = login.toLowerCase() + "@example.org";
        sandbox.displayNameValue = "User " + login;
        userDocuments.push(vm.runInContext(buildDocumentSource, sandbox));
        acls.push(login);
    }
    sandbox.formsDocumentsJSON = JSON.stringify(userDocuments);
    sandbox.formsDocumentAcls = acls;
    sandbox.groupMappings = logins.map((login) => ({ user: login, group: "C8Oreserved_" + login }));
    vm.runInContext(normalizeStep, sandbox);
    return {
        written: JSON.parse(sandbox.formsDocumentsJSON),
        sandbox: sandbox,
        client: client,
        logs: logs
    };
}

// What the PostBulkDocuments "merge" policy stores: the written fields over the stored document.
function merge(stored, written) {
    return Object.assign({}, stored || {}, written);
}

function storedProfile(login, choices) {
    return Object.assign({
        _id: "C8Oreserved_" + login,
        _rev: "3-abc",
        provider: "ad",
        mail: "old-" + login + "@example.org",
        displayName: "Old name",
        c8o_view_type_users: true,
        "~c8oAcl": login
    }, choices);
}

test("a new login gets the default choices", () => {
    const { written, sandbox, client } = runPage(["alice"], {});
    assert.equal(client.calls.length, 1);
    assert.deepEqual(client.calls[0], { db: "c8oforms_fs", ids: ["C8Oreserved_alice"] });
    assert.deepEqual(written, [{
        _id: "C8Oreserved_alice",
        favorites: "",
        published_First: "true",
        language: "fr",
        provider: "ad",
        mail: "alice@example.org",
        editing_rights: "true",
        displayName: "User alice",
        c8o_view_type_users: true,
        "~c8oAcl": "alice"
    }]);
    assert.equal(sandbox.formsNewProfilesCount, 1);
    assert.equal(sandbox.formsExistingProfilesCount, 0);
});

test("an existing login keeps its stored choices, even absent ones", () => {
    const database = {
        "C8Oreserved_bob": storedProfile("bob", { published_First: "false", language: "en", favorites: "app1,app2", editing_rights: "false" }),
        // An older profile without any of the four fields: they must stay absent.
        "C8Oreserved_carol": storedProfile("carol", {})
    };
    const { written, sandbox } = runPage(["bob", "carol"], database);
    assert.deepEqual(written[0], {
        _id: "C8Oreserved_bob",
        provider: "ad",
        mail: "bob@example.org",
        displayName: "User bob",
        c8o_view_type_users: true,
        "~c8oAcl": "bob"
    });
    for (const doc of written) {
        for (const field of USER_CHOICES) {
            assert.equal(field in doc, false, doc._id + " must not carry " + field);
        }
    }
    const bob = merge(database.C8Oreserved_bob, written[0]);
    assert.equal(bob.published_First, "false");
    assert.equal(bob.language, "en");
    assert.equal(bob.favorites, "app1,app2");
    assert.equal(bob.editing_rights, "false");
    assert.equal(bob.mail, "bob@example.org");
    assert.equal(bob.displayName, "User bob");
    const carol = merge(database.C8Oreserved_carol, written[1]);
    for (const field of USER_CHOICES) {
        assert.equal(field in carol, false, "carol must still have no " + field);
    }
    assert.equal(sandbox.formsNewProfilesCount, 0);
    assert.equal(sandbox.formsExistingProfilesCount, 2);
});

test("a mixed page reads its ids once and only completes the new profiles", () => {
    const database = {
        "C8Oreserved_bob": storedProfile("bob", { published_First: "false" }),
        "C8Oreserved_dave": { _id: "C8Oreserved_dave", _rev: "2-x", _deleted: true }
    };
    const { written, sandbox, client, logs } = runPage(["alice", "bob", "dave"], database);
    assert.equal(client.calls.length, 1);
    assert.deepEqual(client.calls[0].ids, ["C8Oreserved_alice", "C8Oreserved_bob", "C8Oreserved_dave"]);
    assert.equal(written[0].published_First, "true");
    assert.equal("published_First" in written[1], false);
    // A deleted profile is created again, as a new one.
    assert.equal(written[2].published_First, "true");
    assert.equal(sandbox.formsNewProfilesCount, 2);
    assert.equal(sandbox.formsExistingProfilesCount, 1);
    assert.equal(sandbox.pagePreparedUserDocumentsCount, 3);
    assert.equal(sandbox.formsWriteAttemptedDocumentsCount, 3);
    assert.ok(logs.some((line) => line.includes("new=2, existing=1")));
});

test("dryRun still counts the documents and the new and existing profiles", () => {
    const database = { "C8Oreserved_bob": storedProfile("bob", { published_First: "false" }) };
    const { sandbox } = runPage(["alice", "bob"], database, { dryRun: true });
    assert.equal(sandbox.pagePreparedUserDocumentsCount, 2);
    assert.equal(sandbox.shouldWriteCurrentPageToForms, false);
    assert.equal(sandbox.formsWriteAttemptedDocumentsCount, 0);
    assert.equal(sandbox.formsNewProfilesCount, 1);
    assert.equal(sandbox.formsExistingProfilesCount, 1);
});

test("with casesensitive=false the lowercase id is looked up", () => {
    const database = { "C8Oreserved_bob": storedProfile("bob", { published_First: "false" }) };
    const { written, client } = runPage(["Bob"], database, { casesensitive: "false" });
    assert.deepEqual(client.calls[0].ids, ["C8Oreserved_bob"]);
    assert.equal(written[0]._id, "C8Oreserved_bob");
    assert.equal(written[0]["~c8oAcl"], "bob");
    assert.equal("published_First" in written[0], false);
});

test("when the lookup fails, no stored choice is overwritten and the error is reported", () => {
    const database = { "C8Oreserved_bob": storedProfile("bob", { published_First: "false" }) };
    const { written, sandbox } = runPage(["alice", "bob"], database, { fail: true });
    for (const doc of written) {
        for (const field of USER_CHOICES) {
            assert.equal(field in doc, false, doc._id + " must not carry " + field);
        }
        assert.ok(doc.mail && doc.displayName && doc.provider && doc["~c8oAcl"]);
    }
    assert.equal(sandbox.formsProfileLookupErrors.length, 1);
    assert.match(sandbox.formsProfileLookupErrors[0], /unauthorized/);
    assert.equal(sandbox.pagePreparedUserDocumentsCount, 2);
});

test("the reactivation of hidden profiles only writes visibility fields", () => {
    const reconcile = stepExpression("Reconcile_Absent_Users");
    const match = reconcile.match(/reactivatedProfiles\.push\((\{[^}]*\})\);/);
    assert.ok(match, "reactivated profile literal not found");
    const doc = vm.runInNewContext("(" + match[1] + ")", { toReactivate: [{ _id: "C8Oreserved_bob" }], i: 0 });
    assert.deepEqual(Object.keys(doc).sort(), ["_id", "c8o_view_type_users", "ldap_sync_disabled", "ldap_sync_disabled_at"]);
});
