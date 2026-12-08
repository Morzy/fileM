const tsParser = require('@typescript-eslint/parser');

module.exports = [
  {
    ignores: ['node_modules/**', 'out/**', 'dist/**']
  },
  {
    files: ['src/**/*.{js,jsx,ts,tsx}', 'electron/**/*.{js,jsx,ts,tsx}', 'electron.vite.config.ts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true }
      }
    },
    rules: {
      // 普通函数声明前后必须有空行。
      'padding-line-between-statements': [
        'error',
        { blankLine: 'always', prev: '*', next: 'function' },
        { blankLine: 'always', prev: 'function', next: '*' }
      ],

      // 类方法前后必须有空行，成员变量之间不作要求。
      'lines-between-class-members': ['error', {
        enforce: [
          { blankLine: 'always', prev: '*', next: 'method' },
          { blankLine: 'always', prev: 'method', next: '*' }
        ]
      }]
    }
  }
];
