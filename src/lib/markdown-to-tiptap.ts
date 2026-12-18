import type { JSONContent } from '@tiptap/core';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { parseRichText } from './rich-text';

/**
 * 또봇이 보낸 Markdown(GFM)을 관리자 편집기와 같은 Tiptap 문서(JSON)로 바꾼다.
 *
 * - 변환은 문법 구조만 따른다. 본문 안의 문장(지시문 포함)은 해석하지 않고 그대로 텍스트로 둔다.
 * - 스키마에 없는 요소는 낮춰서 받지 않고 거부한다. 요소 이름, 줄 번호, 원인을 돌려준다.
 * - 결과는 관리자 저장과 같은 `parseRichText`로 다시 검증한다 (링크 프로토콜, 이미지 경로, 크기 200KB).
 */
export const MARKDOWN_MAX_CHARS = 100_000;
const MAX_ISSUES = 20;
const ASSET_SRC =
  /^\/api\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_LANGUAGE = /^[A-Za-z0-9_+#.-]{1,30}$/;
// ProseMirror는 마크 순서가 스키마 순서와 같아야 한다 (link bold code italic strike).
const MARK_RANK = ['link', 'bold', 'code', 'italic', 'strike'];

export type MarkdownIssue = {
  element: string;
  line: number | null;
  reason: string;
};
export type MarkdownResult =
  { ok: true; doc: JSONContent } | { ok: false; issues: MarkdownIssue[] };

type MdNode = {
  type: string;
  children?: MdNode[];
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  alt?: string | null;
  title?: string | null;
  lang?: string | null;
  position?: { start?: { line?: number } };
};
type Mark = { type: string; attrs?: Record<string, unknown> };

export function markdownToTiptap(markdown: unknown): MarkdownResult {
  if (typeof markdown !== 'string')
    return fail('document', null, 'Markdown 문자열이 아닙니다.');
  if (markdown.length > MARKDOWN_MAX_CHARS)
    return fail(
      'document',
      null,
      `본문은 ${MARKDOWN_MAX_CHARS.toLocaleString('en-US')}자까지 받을 수 있습니다.`,
    );
  const issues: MarkdownIssue[] = [];
  const issue = (node: MdNode, element: string, reason: string) => {
    if (issues.length < MAX_ISSUES)
      issues.push({
        element,
        line: node.position?.start?.line ?? null,
        reason,
      });
    return [] as JSONContent[];
  };

  const inline = (nodes: MdNode[] = [], marks: Mark[] = []): JSONContent[] =>
    nodes.flatMap((node): JSONContent[] => {
      switch (node.type) {
        case 'text':
          return node.value ? [text(node.value, marks)] : [];
        case 'strong':
          return inline(node.children, [...marks, { type: 'bold' }]);
        case 'emphasis':
          return inline(node.children, [...marks, { type: 'italic' }]);
        case 'delete':
          return inline(node.children, [...marks, { type: 'strike' }]);
        case 'inlineCode':
          // code 마크는 다른 마크와 함께 쓸 수 없다 (스키마 excludes).
          return node.value ? [text(node.value, [{ type: 'code' }])] : [];
        case 'break':
          return [{ type: 'hardBreak' }];
        case 'link': {
          const href = node.url ?? '';
          if (!/^(https?:\/\/|mailto:|\/(?!\/))/i.test(href))
            return issue(
              node,
              'link',
              'http, https, mailto 링크나 사이트 내부 경로(/...)만 쓸 수 있습니다.',
            );
          return inline(node.children, [
            ...marks.filter((m) => m.type !== 'link'),
            {
              type: 'link',
              attrs: {
                href,
                target: '_blank',
                rel: 'noopener noreferrer nofollow',
                class: null,
                title: null,
              },
            },
          ]);
        }
        case 'image':
          return issue(
            node,
            'image',
            '이미지는 문단 안에 섞지 말고 한 줄에 단독으로 써야 합니다.',
          );
        case 'html':
          return issue(node, 'html', 'HTML 태그는 지원하지 않습니다.');
        case 'footnoteReference':
          return issue(node, 'footnote', '각주는 지원하지 않습니다.');
        case 'linkReference':
        case 'imageReference':
          return issue(
            node,
            node.type,
            '참조형 링크([text][id])는 지원하지 않습니다. 주소를 바로 쓰세요.',
          );
        default:
          return issue(node, node.type, '지원하지 않는 인라인 요소입니다.');
      }
    });

  const image = (node: MdNode): JSONContent[] => {
    const src = node.url ?? '';
    if (!ASSET_SRC.test(src))
      return issue(
        node,
        'image',
        '사이트에 업로드된 이미지(/api/assets/<id>)만 쓸 수 있습니다. 외부 이미지는 지원하지 않습니다.',
      );
    return [
      {
        type: 'image',
        attrs: { src, alt: node.alt || null, title: node.title || null },
      },
    ];
  };
  const paragraph = (node: MdNode): JSONContent[] => {
    const children = node.children ?? [];
    const images = children.filter((c) => c.type === 'image');
    if (images.length) {
      const rest = children.filter(
        (c) => c.type !== 'image' && !(c.type === 'text' && !c.value?.trim()),
      );
      if (rest.length)
        return issue(
          node,
          'image',
          '이미지는 문단 안에 섞지 말고 한 줄에 단독으로 써야 합니다.',
        );
      return images.flatMap(image);
    }
    const content = inline(children);
    return [{ type: 'paragraph', ...(content.length ? { content } : {}) }];
  };
  const cell = (node: MdNode, header: boolean): JSONContent => {
    const content = inline(node.children);
    return {
      type: header ? 'tableHeader' : 'tableCell',
      content: [{ type: 'paragraph', ...(content.length ? { content } : {}) }],
    };
  };

  const block = (node: MdNode): JSONContent[] => {
    switch (node.type) {
      case 'paragraph':
        return paragraph(node);
      case 'heading': {
        if (node.depth !== 2 && node.depth !== 3)
          return issue(
            node,
            `heading(h${node.depth})`,
            '제목은 ## 과 ### 두 단계만 쓸 수 있습니다.',
          );
        const content = inline(node.children);
        return [
          {
            type: 'heading',
            attrs: { level: node.depth },
            ...(content.length ? { content } : {}),
          },
        ];
      }
      case 'thematicBreak':
        return [{ type: 'horizontalRule' }];
      case 'blockquote': {
        const content = blocks(node.children);
        return [
          {
            type: 'blockquote',
            content: content.length ? content : [{ type: 'paragraph' }],
          },
        ];
      }
      case 'list': {
        const items = (node.children ?? []).flatMap((item): JSONContent[] => {
          if (typeof item.checked === 'boolean')
            return issue(
              item,
              'taskList',
              '체크박스 목록은 지원하지 않습니다.',
            );
          const content = blocks(item.children);
          if (content[0]?.type !== 'paragraph')
            content.unshift({ type: 'paragraph' });
          return [{ type: 'listItem', content }];
        });
        if (!items.length) return [];
        return [
          node.ordered
            ? {
                type: 'orderedList',
                attrs: { start: node.start ?? 1 },
                content: items,
              }
            : { type: 'bulletList', content: items },
        ];
      }
      case 'code':
        return [
          {
            type: 'codeBlock',
            attrs: {
              language:
                node.lang && CODE_LANGUAGE.test(node.lang) ? node.lang : null,
            },
            ...(node.value
              ? { content: [{ type: 'text', text: node.value }] }
              : {}),
          },
        ];
      case 'table': {
        const rows = (node.children ?? []).map((row, index) => ({
          type: 'tableRow',
          content: (row.children ?? []).map((c) => cell(c, index === 0)),
        }));
        return rows.length ? [{ type: 'table', content: rows }] : [];
      }
      case 'html':
        return issue(node, 'html', 'HTML 태그는 지원하지 않습니다.');
      case 'footnoteDefinition':
        return issue(node, 'footnote', '각주는 지원하지 않습니다.');
      case 'definition':
        return issue(
          node,
          'definition',
          '참조형 링크 정의([id]: url)는 지원하지 않습니다.',
        );
      default:
        return issue(node, node.type, '지원하지 않는 요소입니다.');
    }
  };
  const blocks = (nodes: MdNode[] = []) => nodes.flatMap(block);

  let tree: MdNode;
  try {
    tree = fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }) as unknown as MdNode;
  } catch {
    return fail('document', null, 'Markdown을 해석할 수 없습니다.');
  }
  const content = blocks(tree.children);
  if (issues.length) return { ok: false, issues };
  const doc = parseRichText({
    type: 'doc',
    content: content.length ? content : [{ type: 'paragraph' }],
  });
  if (!doc)
    return fail(
      'document',
      null,
      '변환 결과가 편집기 형식 검증을 통과하지 못했습니다 (크기 200KB 초과 또는 허용되지 않는 링크).',
    );
  // 저장, 해시, 비교에 쓰도록 일반 JSON 객체로 돌려준다 (ProseMirror attrs는 null prototype).
  return { ok: true, doc: JSON.parse(JSON.stringify(doc)) as JSONContent };
}

function text(value: string, marks: Mark[]): JSONContent {
  const unique = MARK_RANK.flatMap((name) => {
    const found = marks.filter((m) => m.type === name);
    return found.length ? [found[found.length - 1]] : [];
  });
  return {
    type: 'text',
    text: value,
    ...(unique.length ? { marks: unique } : {}),
  };
}
function fail(element: string, line: number | null, reason: string) {
  return { ok: false as const, issues: [{ element, line, reason }] };
}
