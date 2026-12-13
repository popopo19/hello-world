import { describe, expect, it } from 'vitest';
import { createHandlers } from '../src/main/handlers';
import { dashboardTasks } from '../src/core/todos';
import { setup } from './helpers';

async function world() {
  const s = await setup();
  const h = createHandlers(s.app, { keys: {} as never, pickFolder: async () => null, changed: () => {} }) as any;
  const second = s.app.store.createProject({ name: 'Second', slug: 'second', repoPath: s.repo, defaultBranch: 'main' });
  return { ...s, h, second };
}

describe('dashboard tasks', () => {
  it('lists Open and In progress of every project, projects in project order, each in its own priority order', async () => {
    const { app, project, second } = await world();
    const st = app.store;
    const a = st.addTodo(project.id, 'a1'), b = st.addTodo(project.id, 'a2'), c = st.addTodo(second.id, 'b1'), d = st.addTodo(project.id, 'a3'), e = st.addTodo(second.id, 'b2');
    st.setTodoStatus(d.id, 'in_progress');
    st.setTodoStatus(e.id, 'done');
    st.reorderTodos(project.id, [b.id, a.id]); // a2 now above a1
    const rows = dashboardTasks(st);
    expect(rows.map((r) => [r.projectName, r.todo.title, r.todo.status])).toEqual([
      ['Demo', 'a2', 'open'], ['Demo', 'a1', 'open'], ['Demo', 'a3', 'in_progress'], ['Second', 'b1', 'open'],
    ]);
    expect(rows.every((r) => r.todo.projectId === (r.projectName === 'Demo' ? project.id : second.id))).toBe(true);
    void c;
  });

  it('leaves out Completed and custom columns, and is empty with no tasks', async () => {
    const { app, project } = await world();
    expect(dashboardTasks(app.store)).toEqual([]);
    const col = app.store.addTodoColumn(project.id, 'Review').at(-1)!;
    const t = app.store.addTodo(project.id, 'in custom');
    app.store.setTodoStatus(t.id, col.id);
    app.store.completeTodo(app.store.addTodo(project.id, 'finished').id);
    expect(dashboardTasks(app.store)).toEqual([]);
  });

  it('the window call takes no arguments, and adding a task goes to Open, bottom of the project, with the limits', async () => {
    const { h, project, app } = await world();
    await expect(Promise.resolve().then(() => h.dashboardTasks({ extra: 1 }))).rejects.toThrow();
    h.todoAdd({ projectId: project.id, title: '  first  ' });
    h.todoAdd({ projectId: project.id, title: 'second' });
    expect(h.dashboardTasks().map((r: any) => r.todo.title)).toEqual(['first', 'second']);
    expect(() => h.todoAdd({ projectId: project.id, title: 'x'.repeat(201) })).toThrow();
    expect(() => h.todoAdd({ projectId: project.id, title: 'ok', details: 'x'.repeat(5001) })).toThrow();
    expect(() => h.todoAdd({ projectId: 'nope', title: 'ok' })).toThrow();
    expect(app.store.listTodos(project.id)).toHaveLength(2);
  });

  it('a project with 500 tasks refuses another with a clear message', async () => {
    const { h, project, app } = await world();
    for (let i = 0; i < 500; i++) app.store.addTodo(project.id, `t${i}`);
    expect(() => h.todoAdd({ projectId: project.id, title: 'one more' })).toThrow(/at most 500/);
    expect(h.dashboardTasks()).toHaveLength(500);
  });
});
