import { Markdown } from "@/components/nestcn/markdown";
import type { RenderLink } from "@/components/nestcn/markdown";
import { ThreadLink } from "@/components/nestcn/thread-link";

const Sentence = () => (
  <p className="text-sm leading-relaxed">
    Passed that on while it works. The thread is{" "}
    <ThreadLink agent="antigravity" status="running" onPress={() => {}}>
      Homepage flow and typography
    </ThreadLink>
    , and I will check its result when it ends.
  </p>
);

const threads: Readonly<Record<string, string>> = { "#t1": "claude", "#t2": "codex" };

/** The links of a reply that go to a thread; any other stays a link. */
const renderLink: RenderLink = ({ href, children }) =>
  threads[href] === undefined ? undefined : (
    <ThreadLink agent={threads[href]} status="done" onPress={() => {}}>
      {children}
    </ThreadLink>
  );

const InMarkdown = () => (
  <Markdown renderLink={renderLink}>
    {`Both versions are ready: [README, short](#t1) and [README, with examples](#t2).

The rules they follow are in [the style guide](https://example.com).`}
  </Markdown>
);

export default { "In a sentence": Sentence, "In an agent's reply": InMarkdown };
