import { afterEach, expect, test } from "bun:test";
import { startServer } from "@omp-remote/aggregator/src/main";
import { Config, saveConfig, secretPaths } from "@omp-remote/config";
import {
  newIdentity,
  pairingConfirmation,
  phoneCommitment,
} from "@omp-remote/crypto";
import { PairingStore } from "@omp-remote/crypto/pairing-store";
import { PairClaimResponse } from "@omp-remote/protocol";
import { z } from "zod";
import { writeCheapPassword } from "../../aggregator/test/helpers/password";
import { main } from "../src/main";
import { cleanUp, cleanups, cliDeps, tempDir } from "./helpers/cli";

afterEach(cleanUp);

const PASSWORD = "correct horse battery";

test("pair adds a device next to the ones already trusted, and says the running agent picks it up", async () => {
  const serverDir = await tempDir();
  process.env.OMP_REMOTE_STATE_DIR = serverDir;
  await writeCheapPassword(secretPaths.password, PASSWORD, Date.now() - 1000);
  const server = await startServer(
    Config.parse({
      version: 1,
      machineId: "server",
      server: { listen: { host: "127.0.0.1", port: 0 }, webRoot: serverDir },
    }),
  );
  cleanups.push(() => server.stop());
  const base = `http://127.0.0.1:${server.port}`;
  const login = await fetch(`${base}/auth/login/password`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const { token } = z.object({ token: z.string() }).parse(await login.json());

  // The machine under test: an agent-only config and one device already trusted.
  process.env.OMP_REMOTE_STATE_DIR = await tempDir();
  await saveConfig(
    Config.parse({
      version: 1,
      machineId: "box",
      agent: { serverUrl: base },
    }),
  );
  const existing = await newIdentity();
  const store = new PairingStore(secretPaths.pairing);
  await store.load();
  await store.trust({ id: existing.publicKey, publicKey: existing.publicKey });

  const desktop = await newIdentity();
  const claimPairing = async (code: string): Promise<void> => {
    const { rendezvousId, mac } = await phoneCommitment(
      code,
      desktop.publicKey,
    );
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    };
    const res = await fetch(`${base}/pair/claim`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        rendezvousId,
        phonePub: desktop.publicKey,
        phoneMac: mac,
        confirm: true,
      }),
    });
    if (!res.ok) throw new Error(`claim failed: ${res.status}`);
    const claim = PairClaimResponse.parse(await res.json());
    const confirm = await fetch(`${base}/pair/confirm`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        rendezvousId,
        confirmMac: await pairingConfirmation(
          code,
          claim.machineId,
          claim.hostPub,
          desktop.publicKey,
        ),
      }),
    });
    if (!confirm.ok) throw new Error(`confirm failed: ${confirm.status}`);
  };

  const claimed = Promise.withResolvers<void>();
  const { deps, out } = cliDeps({ sleep: () => claimed.promise });
  const print = deps.print;
  deps.print = (text) => {
    print(text);
    const code = /^Pairing code: (\S+)$/.exec(text)?.[1];
    if (code !== undefined) claimed.resolve(claimPairing(code));
  };

  expect(await main(["pair"], deps)).toBe(0);

  const after = new PairingStore(secretPaths.pairing);
  await after.load();
  expect(after.peers().map((p) => p.id)).toEqual([
    existing.publicKey,
    desktop.publicKey,
  ]);
  expect(out.at(-1)).toBe(
    "This machine now serves 2 devices; the running agent picks the new one up within a few seconds.",
  );
  expect(out.join("\n")).not.toContain("Restart");
  expect(out.join("\n")).not.toContain("replaces");
});
