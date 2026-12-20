import { createRoot } from 'react-dom/client';
import dayjs from 'dayjs';
import 'dayjs/locale/id';

dayjs.locale('id');

import RootApp from './RootApp';

const root = createRoot(document.getElementById('root'));
root.render(<RootApp />);
