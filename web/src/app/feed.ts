import type { Feed } from 'rari'
import { getAllBlogPosts } from '@/lib/content'
import { siteUrl } from '@/lib/site'

export default async function feed(): Promise<Feed> {
  const posts = await getAllBlogPosts()

  return {
    title: 'rari Blog',
    description:
      'Latest news, updates, and insights from the rari team. The React framework that runs on Rust + V8 instead of Node.',
    link: siteUrl,
    language: 'en',
    copyright: `© ${new Date().getFullYear()} rari. All rights reserved.`,
    lastBuildDate: new Date(),
    items: posts.map(post => ({
      title: post.title,
      url: `${siteUrl}/blog/${post.slug}`,
      description: post.description,
      author: post.author,
      pubDate: post.date,
      categories: ['engineering', 'react', 'rust', 'performance'],
    })),
  }
}
