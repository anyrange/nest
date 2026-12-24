import { ProvidersSettings } from "@/components/nestcn/providers-settings";
import { browse, useSamplePage } from "@/demos/providers";

const roles = [
  { name: "default", title: "Default model" },
  { name: "router", title: "Router model" },
];

function Page() {
  const { page, save } = useSamplePage();
  return <ProvidersSettings {...page} roles={roles} onChange={save} onBrowse={browse} />;
}

export default { "The whole page": Page };
