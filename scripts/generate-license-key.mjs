import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicPem = publicKey.export({ type: "spki", format: "pem" });
const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
const directory = path.resolve(".license");
fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(directory, "signing-key.pem"), privatePem, { mode: 0o600 });
fs.writeFileSync(path.resolve("src/license/publicKey.ts"), `/** Verification key for DrawBridge Pro entitlement tokens. The matching private key is a server secret. */
export const LICENSE_PUBLIC_KEY = \`${publicPem.trim()}
\`;
`);
console.log("Wrote src/license/publicKey.ts and .license/signing-key.pem");
console.log("Put the private key in the Vercel LICENSE_SIGNING_KEY environment variable. Do not commit it.");
