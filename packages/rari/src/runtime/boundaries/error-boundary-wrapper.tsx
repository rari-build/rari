'use client'

import type { ComponentType, ErrorInfo, ReactNode } from 'react'
import { Component } from 'react'
import { isNotFoundError } from '../../navigation/not-found'
import { clearTimer } from '../../shared/utils/timer'
import { isAbortError, isComponentType, isRecord } from '../../shared/utils/type-guards'
import { getClientComponents } from '../shared/rari-global'

interface ErrorBoundaryWrapperProps {
  readonly errorComponentId: string
  readonly children: ReactNode
}

interface ErrorBoundaryWrapperState {
  hasError: boolean
  error: Error | null
  ErrorComponent: ComponentType<{ error: Error; reset: () => void }> | null
}

function resolveErrorComponent(
  module: unknown,
): ComponentType<{ error: Error; reset: () => void }> | null {
  if (isComponentType(module)) return module

  if (isRecord(module)) {
    const candidate = module.default ?? module
    return isComponentType(candidate) ? candidate : null
  }

  return null
}

export class ErrorBoundaryWrapper extends Component<
  ErrorBoundaryWrapperProps,
  ErrorBoundaryWrapperState
> {
  private _isMounted = false
  private _pendingTimer: ReturnType<typeof setTimeout> | null = null

  constructor(props: ErrorBoundaryWrapperProps) {
    super(props)
    this.state = { hasError: false, error: null, ErrorComponent: null }
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryWrapperState> {
    return { hasError: true, error }
  }

  componentDidMount(): void {
    this._isMounted = true
  }

  componentWillUnmount(): void {
    this._isMounted = false
    this._pendingTimer = clearTimer(this._pendingTimer)
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    if (isAbortError(error)) return

    console.error('[rari] Error boundary caught error:', error, errorInfo)

    const errorComponentId = this.props.errorComponentId

    if (errorComponentId !== '') {
      const clientComponents = getClientComponents()
      if (errorComponentId in clientComponents) {
        const componentInfo = clientComponents[errorComponentId]
        const existingComponent = resolveErrorComponent(componentInfo.component)

        if (existingComponent) {
          this.setState({ ErrorComponent: existingComponent })
        } else if (componentInfo.loader && !componentInfo.loading) {
          componentInfo.loading = true
          componentInfo
            .loader()
            .then((loadedModule: unknown) => {
              const component = resolveErrorComponent(loadedModule)
              if (component) {
                componentInfo.component = component
                componentInfo.registered = true
                this.setState({ ErrorComponent: component })
              }
              componentInfo.loading = false
            })
            .catch((loadError: unknown) => {
              componentInfo.loading = false
              console.error(`[rari] Failed to load error component ${errorComponentId}:`, loadError)
            })
        }
      }
    }
  }

  reset = (): void => {
    this._pendingTimer = clearTimer(this._pendingTimer)

    this._pendingTimer = setTimeout(() => {
      if (this._isMounted) {
        this.setState({ hasError: false, error: null, ErrorComponent: null })
      }
      this._pendingTimer = null
    }, 50)
  }

  render(): ReactNode {
    if (this.state.hasError && this.state.error) {
      if (isAbortError(this.state.error)) return null

      const { ErrorComponent } = this.state
      if (ErrorComponent) {
        return <ErrorComponent error={this.state.error} reset={this.reset} />
      }

      return (
        <div
          className="rari-error"
          role="alert"
          style={{
            color: 'red',
            border: '1px solid red',
            padding: '10px',
            borderRadius: '4px',
            backgroundColor: '#fff5f5',
          }}
        >
          <strong>Error loading content: </strong>
          {this.state.error.message}
        </div>
      )
    }

    return this.props.children
  }
}

interface NotFoundBoundaryProps {
  readonly notFound: ReactNode
  readonly children: ReactNode
}

interface NotFoundBoundaryState {
  readonly isNotFound: boolean
  readonly renderedChildren: ReactNode
}

export class NotFoundBoundary extends Component<NotFoundBoundaryProps, NotFoundBoundaryState> {
  constructor(props: NotFoundBoundaryProps) {
    super(props)
    this.state = { isNotFound: false, renderedChildren: props.children }
  }

  static getDerivedStateFromError(error: unknown): Partial<NotFoundBoundaryState> {
    if (!isNotFoundError(error)) throw error
    return { isNotFound: true }
  }

  static getDerivedStateFromProps(
    props: NotFoundBoundaryProps,
    state: NotFoundBoundaryState,
  ): NotFoundBoundaryState | null {
    if (props.children === state.renderedChildren) return null
    return { isNotFound: false, renderedChildren: props.children }
  }

  render(): ReactNode {
    return this.state.isNotFound ? this.props.notFound : this.props.children
  }
}
