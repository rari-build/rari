'use client'

import { useState } from 'react'
import {
  describeActionArgs,
  doNothing,
  returnActionDate,
  revalidateActionValues,
  revalidateTargetPath,
  revalidateTargetTag,
  setActionValuesCookie,
  slowAction,
  throwActionError,
} from './actions'

export default function ActionValuesClient() {
  const [args, setArgs] = useState('')
  const [result, setResult] = useState('')
  const [localClicks, setLocalClicks] = useState(0)
  const [thrown, setThrown] = useState('')
  const [slow, setSlow] = useState('')

  return (
    <div>
      <button
        data-testid="send-args"
        type="button"
        onClick={() => {
          void describeActionArgs(
            new Map([['a', 1]]),
            new Set([1]),
            Infinity,
            -0,
            { constructor: 'x', prototype: 1 },
            'x'.repeat(20_000),
            new Date(Date.UTC(2026, 0, 2)),
          ).then(setArgs)
        }}
      >
        Send args
      </button>
      <p data-testid="args-result">{args}</p>

      <button
        data-testid="return-date"
        type="button"
        onClick={() => {
          void returnActionDate().then(value => {
            setResult(
              value instanceof Date ? `Date(${value.toISOString()})` : JSON.stringify(value),
            )
          })
        }}
      >
        Return date
      </button>
      <p data-testid="date-result">{result}</p>

      <button
        data-testid="local-click"
        type="button"
        onClick={() => {
          setLocalClicks(clicks => clicks + 1)
        }}
      >
        Local click
      </button>
      <p data-testid="local-clicks">{localClicks}</p>

      <button
        data-testid="revalidate"
        type="button"
        onClick={() => {
          void revalidateActionValues()
        }}
      >
        Revalidate
      </button>
      <button
        data-testid="set-cookie"
        type="button"
        onClick={() => {
          void setActionValuesCookie()
        }}
      >
        Set cookie
      </button>
      <button
        data-testid="revalidate-target-path"
        type="button"
        onClick={() => {
          void revalidateTargetPath()
        }}
      >
        Revalidate target path
      </button>
      <button
        data-testid="revalidate-target-tag"
        type="button"
        onClick={() => {
          void revalidateTargetTag()
        }}
      >
        Revalidate target tag
      </button>
      <button
        data-testid="do-nothing"
        type="button"
        onClick={() => {
          void doNothing()
        }}
      >
        Do nothing
      </button>
      <button
        data-testid="throw-error"
        type="button"
        onClick={() => {
          throwActionError().then(
            () => {
              setThrown('resolved')
            },
            () => {
              setThrown('rejected')
            },
          )
        }}
      >
        Throw error
      </button>
      <p data-testid="thrown-result">{thrown}</p>
      <button
        data-testid="slow-action"
        type="button"
        onClick={() => {
          slowAction(6000).then(setSlow, () => {
            setSlow('rejected')
          })
        }}
      >
        Slow action
      </button>
      <p data-testid="slow-result">{slow}</p>
    </div>
  )
}
