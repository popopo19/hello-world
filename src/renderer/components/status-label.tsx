import type { InstanceStatus } from '../../shared/types';

/** An agent's status: dot and words. In lists the words are cut with an ellipsis (full text on hover); in a header (`full`) they show whole. Plain text only. */
export function StatusLabel({ status, text, title, full }: { status: InstanceStatus; text: string; title?: string; full?: boolean }) {
  return (
    <span className={full ? 'status full' : 'status cut'} data-status={status} title={title}>
      {full ? text : <span className="clip">{text}</span>}
    </span>
  );
}
