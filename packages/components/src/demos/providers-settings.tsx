import { ProvidersSettings } from "@/components/nestcn/providers-settings";
import { useSamplePage } from "@/demos/providers";

const roles = [
  {
    name: "default",
    title: "New threads",
    description: "The first answers. The next one does when it cannot.",
  },
  { name: "router", title: "Router", description: "Picks who takes a message." },
];

function Page() {
  const { page, save } = useSamplePage();
  return <ProvidersSettings {...page} roles={roles} onChange={save} />;
}

export default { "The whole page": Page };
