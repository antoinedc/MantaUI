// electron-builder 26 signs by the certificate's name, which `codesign` can't
// match when it has an accent ("no identity found"). The options it hands a
// `mac.sign` hook still carry the fingerprint, so sign with those.
export { sign } from "app-builder-lib/out/codeSign/macCodeSign.js";
