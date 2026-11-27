/**
 * file: Lightning Files (ContentVersion), including Enhanced Notes, Chatter and Library files.
 * attachment: Classic Attachments. note: Classic Notes. document: Classic Documents (Documents tab, in folders).
 */
export type Kind = 'file' | 'attachment' | 'note' | 'document';

export const ALL_KINDS: Kind[] = ['file', 'attachment', 'note', 'document'];

/** One exported item, as written to manifest.csv. */
export interface ManifestRow {
  kind: Kind;
  /** ContentVersion Id, Attachment Id or Note Id in the source org. */
  sourceId: string;
  /** Files only. */
  contentDocumentId: string;
  /** Files only: 1, 2, 3… Blank for attachments and notes. */
  versionNumber: string;
  /** Files only: the reason entered when this version was uploaded. */
  reasonForChange: string;
  /** Files only: true for the current version of the document. */
  isLatest: boolean;
  title: string;
  fileName: string;
  sizeBytes: number;
  /** MD5 of the exported bytes. */
  md5: string;
  /** Path relative to the export folder, with forward slashes. */
  localPath: string;
  /** The record the item is filed under. */
  parentId: string;
  parentObject: string;
  createdDate: string;
  lastModifiedDate: string;
  isPrivate: boolean;
  status: 'exported' | 'failed';
  error: string;
}

/** One ContentDocumentLink, as written to links.csv. */
export interface LinkRow {
  contentDocumentId: string;
  linkedEntityId: string;
  linkedObject: string;
  shareType: string;
  visibility: string;
}

export const MANIFEST_COLUMNS: Array<keyof ManifestRow> = [
  'kind',
  'sourceId',
  'contentDocumentId',
  'versionNumber',
  'reasonForChange',
  'isLatest',
  'title',
  'fileName',
  'sizeBytes',
  'md5',
  'localPath',
  'parentId',
  'parentObject',
  'createdDate',
  'lastModifiedDate',
  'isPrivate',
  'status',
  'error',
];

export const LINK_COLUMNS: Array<keyof LinkRow> = ['contentDocumentId', 'linkedEntityId', 'linkedObject', 'shareType', 'visibility'];
