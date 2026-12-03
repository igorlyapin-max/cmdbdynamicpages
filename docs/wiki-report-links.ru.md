# Ссылки на отчёты из вики

Если на одной странице вики нужны несколько отчётов по одной площадке, задайте значение `site` один раз и используйте его в тексте и ссылках. Обычный HTML не подставляет переменные внутри текста или `href`: для подстановки нужен JavaScript или шаблон вики.

В примерах замените `https://reports.example` на адрес вашей установки, `Servers` и `AccessRules` на коды сохранённых шаблонов, а `Cst_QueryTool` на технический корень из ссылки Designer. В обоих динамических шаблонах должен быть объявлен входной параметр `site` подходящего типа, и выборка должна его использовать. `root` служит для маршрутизации и не является входным параметром отчёта.

## Один параметр для нескольких HTML-блоков

Этот вариант работает, если вики разрешает выполнение JavaScript и все блоки находятся в одном HTML-документе. Если вики изолирует блоки в разных `iframe`, один такой скрипт не обновит их все. Поместите скрипт после текста и ссылок.

```html
<div id="report-context" data-site="42"></div>

<p>Площадка: <strong data-show-site></strong></p>

<a data-report-link
   href="https://reports.example/cmdbuild/dynamicpages/ui/run/Servers?root=Cst_QueryTool">
  Серверы площадки
</a>

<a data-report-link
   href="https://reports.example/cmdbuild/dynamicpages/ui/run/AccessRules?root=Cst_QueryTool">
  Правила доступа
</a>

<script>
  (() => {
    const context = document.querySelector('#report-context');
    const site = context.dataset.site;

    document.querySelectorAll('[data-show-site]').forEach(element => {
      element.textContent = site;
    });

    document.querySelectorAll('[data-report-link]').forEach(link => {
      const url = new URL(link.href);
      url.searchParams.set('site', site);
      link.href = url.toString();
    });
  })();
</script>
```

В тексте отобразится `42`, а обе ссылки получат `&site=42`. `URLSearchParams` сохраняет `root` и кодирует пробелы, кириллицу и `&` внутри значения; вручную кодировать значение перед вызовом `set` не нужно.

Чтобы брать параметр из адреса **вики-страницы** (например, `?site=42`), замените строку `const site = context.dataset.site;` на:

```js
const site = new URL(window.location.href).searchParams.get('site') || context.dataset.site;
```

Если параметра в адресе нет или он пустой, используется значение из `data-site`.

## Если JavaScript запрещён

Для подстановки в тексте и нескольких ссылках создайте шаблон средствами своей вики. Например, в MediaWiki после создания шаблона `ОтчётыПлощадки` его можно вызвать как `{{ОтчётыПлощадки|site=42}}`. Сам шаблон должен принять `site`, вывести подпись и подставить URL-кодированное значение в обе ссылки. Готового шаблона с этим именем в продукте нет.

Чтобы открыть один отчёт, достаточно HTML-формы. Если вики разрешает теги формы, браузер сам сформирует `GET` с выбранным значением. Другие блоки страницы форма не обновляет.

```html
<form method="get"
      action="https://reports.example/cmdbuild/dynamicpages/ui/run/Servers">
  <input type="hidden" name="root" value="Cst_QueryTool">
  <label for="servers-site">Площадка</label>
  <select id="servers-site" name="site">
    <option value="42">Площадка 42</option>
    <option value="43">Площадка 43</option>
  </select>
  <button type="submit">Открыть отчёт</button>
</form>
```

## Динамический отчёт и статический снимок

- **Динамический отчёт (`dynamicUser`)** выполняется с действующей сессией CMDBuild и правами пользователя. Параметр ссылки меняет выборку, но не даёт дополнительных прав. Не передавайте ключи, токены или другие секреты в ссылках и HTML-блоках.
- **Статический снимок с точными параметрами (`staticSnapshot`, `exact`)** открывайте по готовой ссылке из Designer. В ней `snapshotParams` хранит типизированные пары, например `[["site",42]]`; число `42` и строка `"42"` различаются. Не заменяйте `snapshotParams` на `site=42` и не добавляйте `site` рядом с ним. Изменение ссылки не создаёт снимок: для другого набора параметров его нужно отдельно опубликовать.

См. также [контракт ссылок Runtime](../README.ru.md#runtime) и [проверку опубликованного снимка](runbook.ru.md#static-snapshot-отсутствует-или-недоступен).
