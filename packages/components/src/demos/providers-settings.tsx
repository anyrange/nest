import { ProvidersSettings } from "@/components/blocks/providers-settings";
import { browse, useSamplePage } from "@/demos/providers";

function Page() {
  const { page, save } = useSamplePage();
  return <ProvidersSettings {...page} onChange={save} onBrowse={browse} />;
}

export default { "The whole page": Page };
