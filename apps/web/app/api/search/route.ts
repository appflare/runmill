import { source } from '@/lib/source';
import { createFromSource } from 'fumadocs-core/search/server';

// Pre-render the search index as JSON for the browser's static client. This
// is Fumadocs' default index: the FlexSearch one it replaced indexed every
// substring of every word and grew to 28 MB, over the 25 MiB a Workers asset
// may be.
export const revalidate = false;

export const { staticGET: GET } = createFromSource(source);
