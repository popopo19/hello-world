import logoWhite from '../assets/helloworld-logo-horizontal-white.svg';
import logo from '../assets/helloworld-logo-horizontal.svg';
import markReversed from '../assets/helloworld-mark-reversed.svg';
import mark from '../assets/helloworld-mark.svg';

/** The logo at the top of the side panel; only the mark when it is a narrow rail. style.css shows the one that suits the theme. */
export function Brand({ collapsed }: { collapsed: boolean }) {
  return (
    <div className="brand">
      <img className="on-light" src={collapsed ? mark : logo} alt="hello world" draggable={false} />
      <img className="on-dark" src={collapsed ? markReversed : logoWhite} alt="hello world" draggable={false} />
    </div>
  );
}
