import { useEffect, useState } from "react";

import { Terminal } from "@/components/nestcn/terminal";

const G = "\u001b[32m";
const R = "\u001b[31m";
const D = "\u001b[90m";
const B = "\u001b[1m";
const X = "\u001b[0m";

const lines = [
  `${D} RUN ${X} v5.1.2 packages/core`,
  "",
  ` ${G}✓${X} test/store.test.ts ${D}(41 tests)${X} 812ms`,
  ` ${G}✓${X} test/timeline.test.ts ${D}(63 tests)${X} 240ms`,
  ` ${G}✓${X} test/harness.test.ts ${D}(28 tests)${X} 1.92s`,
  ` ${R}✗${X} test/workspace.test.ts ${D}(19 tests | 1 failed)${X} 3.41s`,
  `   ${R}× a name a branch and a tag share starts from the branch${X}`,
  `     → expected ${G}'8c1f2ab'${X} to be ${R}'e04d9b7'${X}`,
  "",
  `${B} Test Files ${X} ${R}1 failed${X} | ${G}3 passed${X} (4)`,
  `${B}      Tests ${X} ${R}1 failed${X} | ${G}150 passed${X} (151)`,
];

const Failed = () => (
  <Terminal command="pnpm test core" output={lines.join("\n")} exitCode={1} durationMs={6420} />
);

function Running() {
  const [count, setCount] = useState(1);
  useEffect(() => {
    const timer = setInterval(() => setCount((was) => (was > 34 ? 1 : was + 1)), 260);
    return () => clearInterval(timer);
  }, []);
  const output = Array.from(
    { length: count },
    (_, index) => `${G}✓${X} built ${D}module${X} ${index + 1} of 35`,
  ).join("\n");
  return <Terminal command="pnpm build" output={output} running tail={6} className="min-h-52" />;
}

const Long = () => (
  <Terminal
    cwd="packages/core"
    command={`rg -n "resolveBranch" src`}
    output={Array.from(
      { length: 48 },
      (_, index) => `src/Workspace.ts:${120 + index * 7}:  yield* resolveBranch(name${index})`,
    ).join("\n")}
    tail={6}
  />
);

export default { "A failure": Failed, "As it prints": Running, "The end of a long one": Long };
