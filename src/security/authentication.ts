import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (s: string) => createHash('sha256').update(s).digest();

/** Compares fixed-length digests of every configured key, so timing reveals neither key nor length. */
export function createCredentialCheck(keys: (string | undefined)[]) {
  const expected = keys.filter((k): k is string => !!k).map(digest);
  return (authorization: string | undefined): boolean => {
    const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(authorization ?? '')?.[1];
    const actual = digest(token ?? '');
    let ok = false;
    for (const e of expected) ok = timingSafeEqual(actual, e) || ok;
    return ok && token !== undefined;
  };
}
