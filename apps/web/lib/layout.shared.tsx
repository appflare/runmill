import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { RunmillMark } from '@/components/runmill-mark';
import { appName, gitConfig } from './shared';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <>
          <RunmillMark className="size-5" />
          {appName}
        </>
      ),
    },
    githubUrl: `https://github.com/${gitConfig.user}/${gitConfig.repo}`,
  };
}
