import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { afterEach } from 'vitest'

// 每个用例后卸载组件：jsdom 的 document 在整个文件里是同一个，
// 不清掉的话上一个用例的 DOM 还挂着，getByText 会撞上重复元素而报「found multiple」。
afterEach(cleanup)
