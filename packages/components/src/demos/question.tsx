import { useState } from "react";

import { Question, QuestionOutcome } from "@/components/nestcn/question";
import type { QuestionAnswers, QuestionItem } from "@/components/nestcn/question";

const one: ReadonlyArray<QuestionItem> = [
  {
    id: "ref",
    prompt: "v2 is both a branch and a tag. Which should a worktree start from?",
    options: [
      { id: "branch", label: "The branch", description: "Has the fixes made since the release." },
      { id: "tag", label: "The tag", description: "Exactly what was released in June." },
    ],
    allowFreeText: true,
  },
];

const several: ReadonlyArray<QuestionItem> = [
  {
    id: "where",
    prompt: "Where should the new endpoint live?",
    options: [
      { id: "http", label: "The HTTP server" },
      { id: "mcp", label: "The MCP server" },
      { id: "both", label: "Both" },
    ],
  },
  {
    id: "checks",
    prompt: "What should run before each commit?",
    multiSelect: true,
    options: [
      { id: "types", label: "Types" },
      { id: "lint", label: "Lint" },
      { id: "tests", label: "Tests" },
    ],
  },
  { id: "name", prompt: "What should it be called?", placeholder: "threads.export" },
];

function Asked({ questions }: { readonly questions: ReadonlyArray<QuestionItem> }) {
  const [answers, setAnswers] = useState<QuestionAnswers | "skipped">();
  if (answers === undefined) {
    return (
      <Question questions={questions} onAnswer={setAnswers} onSkip={() => setAnswers("skipped")} />
    );
  }
  return (
    <button type="button" onClick={() => setAnswers(undefined)} className="block w-full text-left">
      {questions.map((question) => {
        const answer = answers === "skipped" ? undefined : answers[question.id];
        const ids = typeof answer === "string" ? [answer] : (answer ?? []);
        const words = ids.map(
          (id) => question.options?.find((option) => option.id === id)?.label ?? id,
        );
        return (
          <QuestionOutcome
            key={question.id}
            prompt={question.prompt}
            answer={words.length === 0 ? undefined : words.join(", ")}
          />
        );
      })}
    </button>
  );
}

const One = () => <Asked questions={one} />;
const Several = () => <Asked questions={several} />;

export default { "One question": One, "Several, one at a time": Several };
