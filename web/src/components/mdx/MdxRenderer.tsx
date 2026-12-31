import type { ComponentProps, ComponentType } from 'react'
import type { BlogMetadata } from '@/lib/content/metadata'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { evaluate } from 'rari/mdx'
import * as runtime from 'react/jsx-runtime'
import remarkGfm from 'remark-gfm'
import NotFoundPage from '@/app/not-found'
import Breadcrumbs from '@/components/content/Breadcrumbs'
import PageHeader from '@/components/content/PageHeader'
import CodeBlock from '@/components/mdx/CodeBlock'
import Heading from '@/components/mdx/Heading'
import MermaidChart from '@/components/mdx/MermaidChart'
import PackageManagerTabs from '@/components/mdx/PackageManagerTabs'
import TerminalBlock from '@/components/mdx/TerminalBlock'
import { getContentRoot } from '@/lib/content'
import { extractBlogMetadata } from '@/lib/content/metadata'
import { withMdxEvaluateCache } from '@/lib/mdx/evaluate-cached'
import { remarkFences } from '@/lib/mdx/remark-fences'
import { getHighlighter, SHIKI_THEMES } from '@/lib/mdx/shiki'

interface MdxRendererProps {
  readonly filePath: string
  readonly className?: string
  readonly pathname?: string
}

async function findContentFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(join(await getContentRoot(), filePath), 'utf-8')
  } catch {
    return null
  }
}

function PageHeaderWithFilePath({
  filePath,
  blogMetadata,
  ...props
}: ComponentProps<typeof PageHeader> &
  Readonly<{ readonly filePath: string; readonly blogMetadata?: BlogMetadata }>) {
  return <PageHeader {...blogMetadata} {...props} filePath={filePath} />
}

function createMdxComponents(filePath: string, blogMetadata?: BlogMetadata) {
  return {
    CodeBlock,
    MermaidChart,
    PackageManagerTabs,
    TerminalBlock,
    PageHeader: (props: any) => (
      <PageHeaderWithFilePath {...props} filePath={filePath} blogMetadata={blogMetadata} />
    ), // oxlint-disable-line react/component-hook-factories
    h2: (props: any) => <Heading level={2} {...props} />,
    h3: (props: any) => <Heading level={3} {...props} />,
    h4: (props: any) => <Heading level={4} {...props} />,
    h5: (props: any) => <Heading level={5} {...props} />,
    h6: (props: any) => <Heading level={6} {...props} />,
  }
}

async function evaluateMdx(filePath: string, content: string): Promise<ComponentType> {
  const highlighter = await getHighlighter()
  const remarkPlugins: any[] = [remarkGfm, [remarkFences, { highlighter, themes: SHIKI_THEMES }]]

  const blogMetadata = filePath.startsWith('blog/') ? extractBlogMetadata(content) : undefined
  const evaluated = await evaluate(content, {
    ...runtime,
    baseUrl: import.meta.url,
    development: false,
    remarkPlugins,
    components: createMdxComponents(filePath, blogMetadata),
  })
  return evaluated.default
}

export default async function MdxRenderer({
  filePath,
  className = '',
  pathname,
}: MdxRendererProps) {
  const content = await findContentFile(filePath)
  if (content == null || content === '') return <NotFoundPage />

  const postTitle = filePath.startsWith('blog/') ? extractBlogMetadata(content).title : undefined

  let MDXContent: ComponentType
  try {
    MDXContent = await withMdxEvaluateCache(filePath, content, async () =>
      evaluateMdx(filePath, content),
    )
  } catch (error) {
    console.error('Error rendering MDX:', error)
    throw error
  }

  return (
    <div
      className={`prose max-w-none overflow-hidden ${className}`}
      style={{
        wordWrap: 'break-word',
        overflowWrap: 'break-word',
      }}
    >
      {pathname != null && pathname !== '' && (
        <Breadcrumbs pathname={pathname} postTitle={postTitle} />
      )}
      <MDXContent />
    </div>
  )
}
