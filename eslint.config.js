import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

const securityRules = {
  'no-unsafe-dom-and-eval': {
    meta: {
      type: 'problem',
      docs: { description: 'Disallow unsafe DOM sinks, dynamic code execution and unsafe blank targets.' },
      schema: [],
      messages: {
        unsafeDom: 'Do not use dangerouslySetInnerHTML.',
        eval: 'Do not use eval or new Function.',
        documentWrite: 'Do not use document.write.',
        blankTarget: 'Links opening a new tab must use rel="noopener noreferrer".',
      },
    },
    create(context) {
      const propertyName = (node) => node?.type === 'Identifier' ? node.name : node?.type === 'Literal' ? node.value : undefined
      const isMemberCall = (node, name) => node?.type === 'MemberExpression' && propertyName(node.property) === name
      const jsxValue = (value) => {
        if (value?.type === 'Literal') return value.value
        if (value?.type === 'JSXExpressionContainer' && value.expression?.type === 'Literal') return value.expression.value
        return undefined
      }
      return {
        JSXAttribute(node) {
          if (node.name?.name === 'dangerouslySetInnerHTML') {
            context.report({ node, messageId: 'unsafeDom' })
          }
        },
        CallExpression(node) {
          const callee = node.callee
          if ((callee.type === 'Identifier' && callee.name === 'eval') || isMemberCall(callee, 'eval')) {
            context.report({ node, messageId: 'eval' })
          }
          if (isMemberCall(callee, 'write') && (
            callee.object.type === 'Identifier' && callee.object.name === 'document'
            || isMemberCall(callee.object, 'document') && callee.object.object.type === 'Identifier' && callee.object.object.name === 'window'
          )) {
            context.report({ node, messageId: 'documentWrite' })
          }
        },
        NewExpression(node) {
          const callee = node.callee
          if ((callee.type === 'Identifier' && callee.name === 'Function') || isMemberCall(callee, 'Function')) {
            context.report({ node, messageId: 'eval' })
          }
        },
        JSXOpeningElement(node) {
          if (node.name?.type !== 'JSXIdentifier' || node.name.name !== 'a') return
          const target = node.attributes.find((attribute) => attribute.type === 'JSXAttribute' && attribute.name?.name === 'target')
          if (!target || (jsxValue(target.value) !== undefined && jsxValue(target.value) !== '_blank')) return
          const rel = node.attributes.find((attribute) => attribute.type === 'JSXAttribute' && attribute.name?.name === 'rel')
          const relTokens = String(jsxValue(rel?.value) ?? '').split(/\s+/)
          if (!relTokens.includes('noopener') || !relTokens.includes('noreferrer')) {
            context.report({ node: target, messageId: 'blankTarget' })
          }
        },
      }
    },
  },
}

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{js,jsx,ts,tsx}'],
    plugins: { 'urban-security': { rules: securityRules } },
    rules: { 'urban-security/no-unsafe-dom-and-eval': 'error' },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
])
