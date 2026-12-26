import { randomBytes } from 'node:crypto';

// 32 random bytes. Printed once; store it in the environment, never in a file under git.
console.log(randomBytes(32).toString('base64url'));
