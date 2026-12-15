import type { Metadata, PageProps } from 'rari'

export default function AboutPage(_params: PageProps) {
  return (
    <div className="bg-white rounded-lg shadow-sm border border-gray-200 p-8">
      <h1 className="text-4xl font-bold text-gray-900 mb-4">About</h1>
      <p className="text-lg text-gray-600 mb-4">This is a rari application using the app router.</p>
      <p className="text-gray-600">
        rari is a React framework that runs on Rust + V8 instead of Node, featuring:
      </p>
      <ul className="list-disc list-inside text-gray-600 mt-4 space-y-2">
        <li>React Server Components</li>
        <li>File-based routing</li>
        <li>Server Actions</li>
        <li>Zero-config setup</li>
        <li>Fast development experience</li>
      </ul>
    </div>
  )
}

export const metadata: Metadata = {
  title: 'About | {{PROJECT_NAME}}',
  description: 'Learn more about this rari application',
}
