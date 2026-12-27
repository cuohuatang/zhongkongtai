// 智能体中控台 × DSH-Go 嫁接模块
// 把中控台 FastAPI 后端（设备 / 任务 / DSH Agent 对话）接进 DSH-Go 的 Flutter
// 界面与主题体系，手机端可直接在 DSH-Go 原生聊天壳里下发指令控制 5 台电脑。
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import '../theme/theme.dart';

class ConsoleScreen extends StatefulWidget {
  const ConsoleScreen({super.key});

  @override
  State<ConsoleScreen> createState() => _ConsoleScreenState();
}

class _ChatLine {
  final String text;
  final bool mine;
  final String state;
  const _ChatLine(this.text, {required this.mine, this.state = ''});
}

class _ConsoleScreenState extends State<ConsoleScreen> with SingleTickerProviderStateMixin {
  late final TabController _tabs = TabController(length: 3, vsync: this);
  final TextEditingController _urlCtrl = TextEditingController(text: 'http://10.0.0.1:8000');
  final TextEditingController _passCtrl = TextEditingController(text: 'zhongkongtai');
  final TextEditingController _inputCtrl = TextEditingController();

  String _server = 'http://10.0.0.1:8000';
  String _password = 'zhongkongtai';
  String _status = '未连接';
  String _target = '__console__';
  bool _sending = false;
  List<dynamic> _devices = [];
  List<dynamic> _tasks = [];
  final List<_ChatLine> _chat = [];
  Timer? _poll;

  @override
  void initState() {
    super.initState();
    _restore();
    _poll = Timer.periodic(const Duration(seconds: 4), (_) => _refresh(silent: true));
  }

  @override
  void dispose() {
    _poll?.cancel();
    _urlCtrl.dispose();
    _passCtrl.dispose();
    _inputCtrl.dispose();
    _tabs.dispose();
    super.dispose();
  }

  Future<void> _restore() async {
    final p = await SharedPreferences.getInstance();
    if (!mounted) return;
    setState(() {
      _server = p.getString('zkt_server') ?? 'http://10.0.0.1:8000';
      _password = p.getString('zkt_password') ?? 'zhongkongtai';
      _urlCtrl.text = _server;
      _passCtrl.text = _password;
    });
    _refresh();
    _loadHistory();
  }

  Uri _uri(String path) => Uri.parse('$_server$path').replace(queryParameters: {'password': _password});

  Future<dynamic> _req(String method, String path, [Object? body]) async {
    final headers = {'Content-Type': 'application/json'};
    final client = http.Client();
    try {
      http.Response r;
      final u = _uri(path);
      if (method == 'POST') {
        r = await client.post(u, headers: headers, body: body == null ? null : jsonEncode(body)).timeout(const Duration(seconds: 8));
      } else {
        r = await client.get(u, headers: headers).timeout(const Duration(seconds: 8));
      }
      if (r.statusCode >= 400) throw Exception('HTTP ${r.statusCode}: ${r.body}');
      return jsonDecode(r.body);
    } finally {
      client.close();
    }
  }

  Future<void> _refresh({bool silent = false}) async {
    try {
      final snap = await _req('GET', '/api/state');
      if (!mounted) return;
      setState(() {
        _devices = (snap['devices'] as List?) ?? [];
        _tasks = (snap['tasks'] as List?) ?? [];
        _status = '已连接 · ${_devices.length} 台设备';
      });
    } catch (e) {
      if (mounted && !silent) setState(() => _status = '连接失败：${e.toString().split("\n").first}');
    }
  }

  Future<void> _loadHistory() async {
    try {
      final data = await _req('GET', '/api/chat/history');
      if (!mounted) return;
      final msgs = (data['messages'] as List?) ?? [];
      final lines = <_ChatLine>[];
      for (final m in msgs) {
        final title = (m['title'] ?? '').toString();
        final result = (m['result'] ?? '').toString();
        final state = (m['state'] ?? '').toString();
        lines.add(_ChatLine(title, mine: true, state: state));
        if (result.isNotEmpty) {
          lines.add(_ChatLine(result, mine: false, state: state));
        } else if (state == 'pending' || state == 'running') {
          lines.add(_ChatLine('⏳ DSH 执行中…', mine: false, state: state));
        }
      }
      setState(() {
        _chat.clear();
        _chat.addAll(lines);
      });
    } catch (_) {}
  }

  Future<void> _send() async {
    final msg = _inputCtrl.text.trim();
    if (msg.isEmpty || _sending) return;
    setState(() {
      _sending = true;
      _chat.add(_ChatLine(msg, mine: true));
      _inputCtrl.clear();
    });
    try {
      await _req('POST', '/api/chat', {'message': msg, 'device_id': _target});
      await Future<void>.delayed(const Duration(milliseconds: 600));
      await _loadHistory();
      await _refresh(silent: true);
    } catch (e) {
      if (mounted) _chat.add(_ChatLine('❌ ${e.toString().split("\n").first}', mine: false));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Future<void> _action(String path, [Object? body]) async {
    try {
      await _req('POST', path, body);
      await _refresh();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('指令已下发')));
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('失败：${e.toString().split("\n").first}')));
      }
    }
  }

  Future<void> _editServer() async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('中控台服务器'),
        content: Column(mainAxisSize: MainAxisSize.min, children: [
          TextField(controller: _urlCtrl, decoration: const InputDecoration(labelText: '后端地址', hintText: 'http://10.0.0.1:8000')),
          const SizedBox(height: 8),
          TextField(controller: _passCtrl, obscureText: true, decoration: const InputDecoration(labelText: '访问密码')),
        ]),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('保存并连接')),
        ],
      ),
    );
    if (ok != true) return;
    final p = await SharedPreferences.getInstance();
    await p.setString('zkt_server', _urlCtrl.text.trim());
    await p.setString('zkt_password', _passCtrl.text.trim());
    setState(() {
      _server = _urlCtrl.text.trim().replaceAll(RegExp(r'/+$'), '');
      _password = _passCtrl.text.trim();
    });
    _refresh();
    _loadHistory();
  }

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final cs = Theme.of(context).colorScheme;
    return Scaffold(
      appBar: AppBar(
        title: const Text('智能体中控台 V0.1.1'),
        actions: [
          IconButton(onPressed: _editServer, tooltip: '服务器设置', icon: const Icon(Icons.settings_ethernet)),
        ],
        bottom: TabBar(controller: _tabs, tabs: const [
          Tab(text: '💬 Agent 对话', icon: Icon(Icons.chat_bubble_outline, size: 16)),
          Tab(text: '🖥 设备', icon: Icon(Icons.computer, size: 16)),
          Tab(text: '📋 任务', icon: Icon(Icons.task_alt, size: 16)),
        ]),
      ),
      body: Column(children: [
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
          color: cs.surfaceContainerLow,
          child: Row(children: [
            Icon(Icons.circle, size: 9, color: _status.startsWith('已连接') ? colors.success : colors.warning),
            const SizedBox(width: 8),
            Expanded(child: Text(_status, style: Theme.of(context).textTheme.bodySmall, overflow: TextOverflow.ellipsis)),
            TextButton.icon(onPressed: () { _refresh(); _loadHistory(); }, icon: const Icon(Icons.refresh, size: 15), label: const Text('刷新')),
          ]),
        ),
        Expanded(child: TabBarView(controller: _tabs, children: [
          _chatView(cs, colors),
          _deviceView(cs, colors),
          _taskView(cs, colors),
        ])),
      ]),
    );
  }

  Widget _chatView(ColorScheme cs, DshColors colors) {
    return Column(children: [
      Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
        child: Row(children: [
          const Text('目标：', style: TextStyle(fontSize: 13)),
          const SizedBox(width: 6),
          Expanded(child: DropdownButtonFormField<String>(
            initialValue: _target,
            isExpanded: true,
            decoration: const InputDecoration(isDense: true, border: OutlineInputBorder(), labelText: '下发对象'),
            items: [
              const DropdownMenuItem(value: '__console__', child: Text('中控台（DSH 自动调度）')),
              ..._devices.map((d) => DropdownMenuItem(
                value: d['id'].toString(),
                child: Text('${d['name']} · ${d['os']}'),
              )),
            ],
            onChanged: (v) => setState(() => _target = v ?? '__console__'),
          )),
        ]),
      ),
      Expanded(child: ListView.builder(
        padding: const EdgeInsets.all(12),
        itemCount: _chat.length,
        itemBuilder: (_, i) {
          final m = _chat[i];
          final align = m.mine ? Alignment.centerRight : Alignment.centerLeft;
          final bg = m.mine ? cs.primaryContainer : cs.surfaceContainerHighest;
          final fg = m.mine ? cs.onPrimaryContainer : cs.onSurface;
          return Padding(
            padding: const EdgeInsets.symmetric(vertical: 5),
            child: Align(alignment: align, child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: MediaQuery.of(context).size.width * 0.82),
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 9),
                decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(16)),
                child: Text(m.text, style: TextStyle(color: fg, fontSize: 14, height: 1.45)),
              ),
            )),
          );
        },
      )),
      SafeArea(child: Padding(
        padding: const EdgeInsets.fromLTRB(10, 6, 10, 10),
        child: Row(children: [
          Expanded(child: TextField(
            controller: _inputCtrl,
            minLines: 1,
            maxLines: 4,
            decoration: const InputDecoration(hintText: '对智能体说：给 5 台电脑部署 Freefall…', border: OutlineInputBorder()),
            onSubmitted: (_) => _send(),
          )),
          const SizedBox(width: 8),
          FilledButton(
            onPressed: _sending ? null : _send,
            style: FilledButton.styleFrom(minimumSize: const Size(56, 52)),
            child: _sending ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : const Icon(Icons.send),
          ),
        ]),
      )),
    ]);
  }

  Widget _deviceView(ColorScheme cs, DshColors colors) {
    if (_devices.isEmpty) return const Center(child: Text('暂无设备，请确认中控台后端已启动'));
    return ListView.builder(
      padding: const EdgeInsets.all(12),
      itemCount: _devices.length,
      itemBuilder: (_, i) {
        final d = _devices[i];
        final id = d['id'].toString();
        final online = (d['agent'] ?? '').toString() == 'online';
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: Padding(padding: const EdgeInsets.all(12), child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: [
              Icon(Icons.computer, color: online ? colors.success : colors.textTertiary),
              const SizedBox(width: 10),
              Expanded(child: Text('${d['name']}', style: Theme.of(context).textTheme.titleMedium)),
              Chip(label: Text('${d['os']}'), visualDensity: VisualDensity.compact),
            ]),
            const SizedBox(height: 6),
            Text('电源 ${d['power']} · Agent ${d['agent']} · CPU ${d['cpu'] ?? '-'}% · 内存 ${d['mem'] ?? '-'}%',
                style: Theme.of(context).textTheme.bodySmall),
            const SizedBox(height: 10),
            Wrap(spacing: 8, children: [
              OutlinedButton.icon(
                icon: const Icon(Icons.rocket_launch, size: 16),
                label: const Text('部署 Freefall'),
                onPressed: () => _action('/api/plugins/deploy', {'key': 'freefall', 'path': '', 'devices': [id]}),
              ),
              OutlinedButton.icon(
                icon: const Icon(Icons.power_settings_new, size: 16),
                label: const Text('开机'),
                onPressed: () => _action('/api/device/$id/power/on'),
              ),
              OutlinedButton.icon(
                icon: const Icon(Icons.power_off, size: 16),
                label: const Text('关机'),
                onPressed: () => _action('/api/device/$id/power/off'),
              ),
            ]),
          ])),
        );
      },
    );
  }

  Widget _taskView(ColorScheme cs, DshColors colors) {
    if (_tasks.isEmpty) return const Center(child: Text('暂无任务'));
    return ListView.builder(
      padding: const EdgeInsets.all(12),
      itemCount: _tasks.length,
      itemBuilder: (_, i) {
        final t = _tasks.reversed.toList()[i];
        final state = (t['state'] ?? '').toString();
        return Card(
          margin: const EdgeInsets.only(bottom: 8),
          child: ListTile(
            leading: Icon(state == 'done' ? Icons.check_circle : state == 'failed' ? Icons.error : Icons.hourglass_top,
                color: state == 'done' ? colors.success : state == 'failed' ? colors.danger : colors.warning),
            title: Text('${t['title']}'),
            subtitle: Text('${t['device_id']} · $state${t['result'] == null || t['result'] == '' ? '' : '\n${t['result']}'}'),
            isThreeLine: t['result'] != null && '${t['result']}'.isNotEmpty,
            trailing: state == 'pending'
                ? TextButton(onPressed: () => _action('/api/task/${t['id']}/approve'), child: const Text('批准'))
                : null,
          ),
        );
      },
    );
  }
}
