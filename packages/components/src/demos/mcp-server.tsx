import { useState } from "react";

import { McpServer } from "@/components/nestcn/mcp-server";
import type { McpTool } from "@/components/nestcn/mcp-server";
import { Button } from "@/components/ui/button";

function Servers() {
  const [tools, setTools] = useState<ReadonlyArray<McpTool>>([
    { name: "search_issues", description: "Find issues by text, state and label." },
    { name: "read_issue", description: "An issue with its comments and events." },
    { name: "close_issue", description: "Close one, with a reason.", disabled: true },
  ]);
  return (
    <div className="flex flex-col divide-y divide-border">
      <McpServer
        name="GitHub"
        transport="api.githubcopilot.com/mcp"
        tools={tools}
        defaultOpen
        onToolChange={({ name }, on) =>
          setTools((was) =>
            was.map((tool) => (tool.name === name ? { ...tool, disabled: !on } : tool)),
          )
        }
      />
      <McpServer
        name="Sentry"
        state="unauthorized"
        transport="mcp.sentry.dev"
        actions={
          <Button size="sm" variant="outline">
            Sign in
          </Button>
        }
      />
      <McpServer name="Browser" state="connecting" transport="npx browser-mcp" />
      <McpServer
        name="Postgres"
        state="failed"
        transport="uvx postgres-mcp"
        error="It exited with code 1: DATABASE_URL is not set."
      />
    </div>
  );
}

export default { "What an agent is given": Servers };
