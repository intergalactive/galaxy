((now, pac) => {
    "use strict";
    delete Math.random;
    delete globalThis.performance;
    delete globalThis.Atomics;
    delete globalThis.SharedArrayBuffer;

    // Do not subclass Date: Object.getPrototypeOf(subclass) would expose the real clock.
    const Original = Date;
    const construct = Reflect.construct;
    function FrozenDate(...args) {
        if (!new.target) return new Original(now).toString();
        return construct(Original, args.length ? args : [now], new.target);
    }
    FrozenDate.prototype = Original.prototype;
    Object.defineProperty(FrozenDate.prototype, "constructor", { value: FrozenDate });
    Object.assign(FrozenDate, { now: () => now, UTC: Original.UTC, parse: Original.parse });
    Object.defineProperty(globalThis, "Date", {
        value: Object.freeze(FrozenDate), writable: false, configurable: false
    });

    if (!pac) {
        globalThis.host = Object.freeze({ call: globalThis.__s9Call });
        delete globalThis.__s9Call;
        return;
    }

    globalThis.isPlainHostName = host => !host.includes(".");
    globalThis.dnsDomainIs = (host, domain) => host.endsWith(domain);
    globalThis.shExpMatch = (text, pattern) => {
        // Shell '*' and '?' only; no regex compilation or environment queries.
        let i = 0, j = 0, star = -1, retry = 0;
        while (i < text.length) {
            if (pattern[j] === "*") { star = j++; retry = i; }
            else if (pattern[j] === "?" || pattern[j] === text[i]) { i++; j++; }
            else if (star >= 0) { j = star + 1; i = ++retry; }
            else return false;
        }
        while (pattern[j] === "*") j++;
        return j === pattern.length;
    };
})
