/** Tools an agent may be offered, all checked by the permission gate on our side. */
export const FILE_TOOLS = ['read_file', 'write_file', 'edit_file', 'list_files'];
export const AGENT_TOOLS = [
  'request_access', 'run_command', 'git_commit', 'update_branch', 'merge_branch', 'read_agent_work',
  'list_agents', 'ask_agent', 'assign_task', 'get_task_status',
  'remember', 'recall', 'edit_memory', 'delete_memory',
  'update_project_doc', 'read_todos', 'add_todo', 'edit_todo', 'set_todo_status', 'reorder_todos',
  'list_project_files', 'read_project_file', 'write_project_file',
  'ask_user', 'propose_instructions', 'web_search', 'web_fetch',
];
