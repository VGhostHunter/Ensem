import { useRef, useState } from 'react';
import { Icon } from '../ui/Icon.tsx';

export function Composer({ participants, onSend, disabled, disabledReason, designLocked = false }: {
  participants: string[];
  onSend: (text: string) => void | boolean | Promise<void | boolean>;
  disabled: boolean;
  disabledReason?: string | undefined;
  designLocked?: boolean;
}) {
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const mention = disabled ? null : text.match(/(?:^|\s)@([^\s@]*)$/);
  const suggestions = mention
    ? participants.filter(participant => participant.toLowerCase().includes(mention[1]!.toLowerCase())) : [];

  return (
    <form className="composer" data-locked={Boolean(disabledReason)} onSubmit={async event => {
      event.preventDefault();
      const message = text.trim();
      if (!message || disabled) return;
      const sent = await onSend(message);
      if (sent !== false) setText('');
    }}>
      {disabledReason && <p className="ph row" role="status"><Icon name="lock" size={13} />{disabledReason}</p>}
      <textarea
        ref={input}
        aria-label="群聊消息"
        placeholder="说点什么，@ 成员可以点名…"
        rows={2}
        value={text}
        hidden={Boolean(disabledReason)}
        disabled={disabled}
        onChange={event => setText(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {suggestions.length > 0 && (
        <div aria-label="群聊成员" className="row composer-mentions">
          {suggestions.map(participant => (
            <button key={participant} type="button" className="pillbtn" onClick={() => {
              setText(text.replace(/@[^\s@]*$/, `@${participant} `)); input.current?.focus();
            }}>@{participant}</button>
          ))}
        </div>
      )}
      <div className="ctl row">
        <button type="button" className="pillbtn" disabled={disabled} onClick={() => {
          setText(current => current + (current && !/\s$/.test(current) ? ' @' : '@'));
          input.current?.focus();
        }}><Icon name="at" size={13} />提及</button>
        {designLocked && <button type="button" className="pillbtn" disabled><Icon name="file" size={13} />引用设计</button>}
        <button type="submit" className={disabledReason ? 'pillbtn composer-send' : 'btn primary plain sm composer-send'}
          disabled={disabled || !text.trim()}>发送 <Icon name="send" size={12} /></button>
      </div>
    </form>
  );
}
