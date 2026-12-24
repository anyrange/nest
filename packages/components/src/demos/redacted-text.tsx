import { RedactedText } from "@/components/nestcn/redacted-text";

const Email = () => (
  <p className="text-[13px] text-muted-foreground">
    Signed in as <RedactedText value="ada@example.com" label="email" className="text-foreground" />
  </p>
);

export default { "Press it to show it": Email };
