import { reactive, computed, watch } from 'vue';
import Papa from 'papaparse';
import { debounce } from 'lodash-es';
import type { GradeRecord, GradeQuestion, Score, GradeFile, Stat } from '../components/models';
import { useApiStore } from '@/stores/api';
import router from '@/router';
import { gradeExpression } from '@/utils/gradeExpression';
import { roundGrade, scaledGrade } from '@amcui/exam-core';

export default class GradeService {
  private API;
  private loadGeneration = 0;
  get readOnly() {
    return this.API.isReadOnly;
  }

  grade = reactive({
    isLoading: true,
    showLoading: false,
    loadingTimeout: undefined as number | undefined,
    stats: [] as Stat[],
    files: [] as GradeFile[],
    students: {
      fields: ['id'],
      data: [] as any[]
    },
    studentsLookup: {} as { [key: string]: any },
    // pivot data
    scores: {} as { [key: string]: GradeRecord },
    unmatched: {} as { [key: string]: GradeRecord },
    questions: {} as { [key: string]: GradeQuestion },
    pages: {} as { [key: string]: number }, // copy:question -> page
    whys: {} as { [key: string]: string },
    maxPoints: 0,
    test: {}
  });

  acknowledgedWhys = computed(() => {
    return this.API.options.options.acknowledgedWhys &&
      this.API.options.options.acknowledgedWhys !== ''
      ? this.API.options.options.acknowledgedWhys?.split(',')
      : [];
  });

  acknowledgeWhy(why: string) {
    if (this.API.isReadOnly) return;
    const ack = this.acknowledgedWhys.value;
    if (ack.indexOf(why) < 0) {
      ack.push(why);
      this.API.options.options.acknowledgedWhys = ack.join(',');
      this.API.saveOptions();
      router.push(this.nextWhyRoute.value);
    }
  }

  whysCount = computed(() => {
    return Object.values(this.grade.whys).reduce(
      (acc, value) => {
        if (!value) {
          return acc;
        }
        if (acc[value]) {
          acc[value]++;
        } else {
          acc[value] = 1;
        }
        return acc;
      },
      {} as { [key: string]: number }
    );
  });

  whysQueue = computed(() => {
    const filter = ['E', 'V'];
    return Object.keys(this.grade.whys)
      .filter(
        (key) =>
          this.grade.whys[key] &&
          filter.includes(this.grade.whys[key]) &&
          !this.acknowledgedWhys.value.includes(key)
      )
      .sort();
  });

  nextWhyRoute = computed(() => {
    if (this.whysQueue.value.length > 0) {
      const [student, copy, question] = this.whysQueue.value[0].split(':');
      return {
        name: 'ScanPreview',
        params: {
          project: this.API.project,
          student,
          page: this.grade.pages[student + ':' + question],
          copy,
          question
        }
      };
    }
    return {
      name: 'Grade',
      params: {
        project: this.API.project
      }
    };
  });

  constructor() {
    this.API = useApiStore();
    watch(
      () => [this.API.isReadOnly, this.API.project],
      () => {
        this.debounceSaveCSV.cancel();
      }
    );
  }

  startLoading() {
    this.grade.isLoading = true;
    if (!this.grade.loadingTimeout) {
      this.grade.loadingTimeout = window.setTimeout(() => {
        this.grade.showLoading = true;
      }, 1000);
    }
  }

  stopLoading() {
    if (this.grade.loadingTimeout) {
      window.clearTimeout(this.grade.loadingTimeout);
      this.grade.loadingTimeout = undefined;
    }
    this.grade.showLoading = false;
    this.grade.isLoading = false;
  }

  loadData() {
    if (this.API.options.status.archiving === '1') return;
    const project = this.API.project;
    const generation = ++this.loadGeneration;
    this.debounceSaveCSV.cancel();
    this.startLoading();
    // reset data;
    this.grade.stats = [];
    this.grade.files = [];
    this.grade.students = {
      fields: ['id'],
      data: []
    };
    this.grade.studentsLookup = {};
    this.API.$http.get(this.API.URL + '/project/' + this.API.project + '/csv').then((r: any) => {
      if (generation !== this.loadGeneration || project !== this.API.project) return;
      this.parseCSV(r.data as string);
      this.loadScores(generation).then(() => {
        if (generation !== this.loadGeneration || project !== this.API.project) return;
        if (!this.API.isReadOnly) this.calculateGrades();
      });
    });

    this.API.$http.get(this.API.URL + '/project/' + this.API.project + '/stats').then((r: any) => {
      if (generation === this.loadGeneration && project === this.API.project)
        this.grade.stats = r.data;
    });

    this.API.$http.get(this.API.URL + '/project/' + this.API.project + '/gradefiles').then(
      (r: any) => {
        if (generation !== this.loadGeneration || project !== this.API.project) return;
        this.grade.files = r.data || [];
        this.grade.files.forEach((file) => {
          if (!file.meta.selected) {
            file.meta.selected = {};
          }
        });
      },
      () => {
        this.grade.files = [];
      }
    );
  }

  loadScores(generation = this.loadGeneration) {
    const project = this.API.project;
    this.startLoading();
    return this.API.$http.get(this.API.URL + '/project/' + this.API.project + '/scores').then(
      (r: any) => {
        if (generation !== this.loadGeneration || project !== this.API.project) return;
        //pivot data
        this.grade.scores = {};
        this.grade.unmatched = {};
        this.grade.questions = {};
        this.grade.pages = {};
        this.grade.whys = {};
        this.grade.maxPoints = 0;
        r.data.forEach((row: Score) => {
          const key = row.student + ':' + row.copy;
          let id = key;
          let target: keyof { unmatched: any; scores: any } = 'unmatched';
          if (row.id && this.getStudentById(row.id)) {
            id = row.id;
            target = 'scores';
          }

          if (!this.grade[target].hasOwnProperty(id)) {
            this.grade[target][id] = {
              id: row.id,
              key: key,
              student: row.student,
              copy: row.copy,
              questions: {},
              total: 0
            };
          }
          if (!this.grade.questions.hasOwnProperty(row.title)) {
            this.grade.questions[row.title] = {
              max: row.max,
              question: row.question,
              pages: {}
            };
            this.grade.maxPoints += row.max;
          }
          const pageKey = row.student + ':' + row.question;
          if (!this.grade.pages.hasOwnProperty(pageKey)) {
            this.grade.pages[pageKey] = row.page;
          }
          this.grade.questions[row.title].pages[row.student] = row.page;
          this.grade[target][id].total += row.score;
          this.grade[target][id].questions[row.title] = row.score;

          this.grade.whys[key + ':' + row.question] = row.why;
        });

        // initial value for custom options data
        if (!this.API.isReadOnly && !this.API.options.options.points_max) {
          this.API.options.options.points_max = this.grade.maxPoints.toString();
        }

        if (!this.API.isReadOnly && !this.API.options.options.final_grade_formula) {
          this.API.options.options.final_grade_formula = 'row.Grade';
        }
        this.stopLoading();
      },
      () => {
        this.stopLoading();
      }
    );
  }
  // parse CSV data and integrate into into the in memory table
  // source server CSV local paste data or csv.
  // match by id key
  parseCSV(csv: string) {
    if (this.API.isReadOnly) {
      const result = Papa.parse<Record<string, unknown>>(csv, {
        header: true,
        dynamicTyping: (field) => field !== 'id',
        skipEmptyLines: true
      });
      this.grade.students.fields = result.meta.fields || [];
      this.grade.students.data = result.data;
      this.grade.studentsLookup = Object.fromEntries(
        result.data.map((row) => [String(row.id), row])
      );
      return;
    }
    const result = Papa.parse(csv, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: true
    });
    if (!result || !result.meta || !result.meta.fields) return;
    //merge keys
    result.meta.fields.forEach((field, index) => {
      // fix empty columns
      if (field === '') {
        field = 'Column ' + (index + 1);
        result.data.forEach((row: any) => {
          row[field] = row[''];
        });
      }
      if (this.grade.students.fields.indexOf(field) < 0) {
        this.grade.students.fields.push(field);
      }
    });

    result.data.forEach((row: any) => {
      if (!row.hasOwnProperty('id') || row.id === '' || row.id === null || row.id === undefined) {
        //new unique id
        row.id =
          this.grade.students.data.reduce((max: number, s: any) => {
            const current = Number(s.id);
            return isNaN(current) ? max : current > max ? current : max;
          }, 0) + 1;
      }
      // TODO-test merge data with same id? #44
      const existingRow = this.getStudentById(row.id as string | number);
      if (existingRow) {
        Object.assign(existingRow, row);
      } else {
        this.grade.students.data.push(row);
        this.grade.studentsLookup[row.id] = row;
      }
    });
    this.debounceSaveCSV();
  }

  getStudentById(id: number | string) {
    return this.grade.studentsLookup[String(id)];
  }

  removeStudent(student: any) {
    if (this.API.isReadOnly) return;
    this.unmatchStudent(student);
    this.grade.students.data.splice(this.grade.students.data.indexOf(student), 1);
    delete this.grade.studentsLookup[student.id];
  }

  unmatchStudent(student: any) {
    if (this.API.isReadOnly) return;
    const score = this.grade.scores[student.id];
    if (score) {
      this.API.$http
        .post(this.API.URL + '/project/' + this.API.project + '/association/manual', {
          student: score.student,
          copy: score.copy,
          id: 'NULL'
        })
        .then(() => {
          this.grade.unmatched[student.id] = score;
          delete this.grade.scores[student.id];
        });
    }
  }

  annotateScore(score: GradeRecord) {
    if (this.API.isReadOnly) {
      if (this.API.options.status.archived && this.API.options.status.archiving !== '1')
        window.open(this.API.getAnnotatedURL(score.student, score.copy), '_blank', 'noopener');
      return;
    }
    this.API.$http.post(this.API.URL + '/project/' + this.API.project + '/annotate', {
      ids: [score.copy ? score.student + ':' + score.copy : score.student]
    });
  }

  annotateAll() {
    if (this.API.isReadOnly) return;
    this.API.$http.post(this.API.URL + '/project/' + this.API.project + '/annotate');
  }

  // file handling

  exportData() {
    return Papa.unparse(JSON.parse(JSON.stringify(this.grade.students)));
  }

  exportAllData() {
    const data = JSON.parse(JSON.stringify(this.grade.students)) as {
      fields: string[];
      data: any[];
    };
    Object.keys(this.grade.questions).forEach((key) => {
      data.fields.push(key);
      data.data.forEach((row) => {
        row[key] = this.grade.scores[row.id] ? this.grade.scores[row.id].questions[key] : '';
      });
    });
    return Papa.unparse(data);
  }

  makeFunc(func: string) {
    return gradeExpression(func);
  }

  importCols(file: GradeFile) {
    if (this.API.isReadOnly) return;
    const studentLookupFunc = this.makeFunc(file.studentLookup);
    const lookupValueFunc = this.makeFunc(file.fileLookup);
    //merge field
    const fields = [] as any[];
    for (const index in file.meta.selected) {
      if (file.meta.selected.hasOwnProperty(index)) {
        if (parseInt(index, 10) >= file.meta.fields.length) {
          continue;
        }
        const field = file.meta.fields[index];
        fields.push(field);
        if (this.grade.students.fields.indexOf(field) < 0) {
          this.grade.students.fields.push(field);
        }
      }
    }

    file.data.forEach((row) => {
      const lookupValue = lookupValueFunc(row);
      if (lookupValue) {
        this.grade.students.data.forEach((studentRow) => {
          if (studentLookupFunc(studentRow) === lookupValue) {
            fields.forEach((field) => {
              studentRow[field] = row[field];
            });
          }
        });
      }
    });
    this.calculateGrades();
  }

  addNewFile(data: any, name?: string) {
    if (this.API.isReadOnly) return;
    if (!name) {
      name = 'CSV#' + this.grade.files.length;
    }
    Papa.parse(data, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: true,
      complete: (results: any) => {
        results.name = name;
        results.studentLookup = 'row.name.toLowerCase()';
        results.fileLookup = '(row["First Name"]  +  " " + row.last_name).toLowerCase()';
        results.demoid = 1;
        results.meta.selected = {};
        const index = this.grade.files.push(results as GradeFile);
        this.saveFiles();
        router.push({
          name: 'Grade',
          params: {
            project: this.API.project,
            tab: `file${index - 1}`
          }
        });
      }
    });
  }

  removeFile(file: GradeFile) {
    if (this.API.isReadOnly) return;
    this.grade.files.splice(this.grade.files.indexOf(file), 1);
    this.saveFiles();
  }
  saveFiles() {
    if (this.API.isReadOnly) return;
    this.API.$http.post(`${this.API.URL}/project/${this.API.project}/gradefiles`, this.grade.files);
  }

  renameColumn(currentName: string, newName: string, fields: string[], data: any[]) {
    const index = fields.indexOf(currentName);
    if (newName && newName !== currentName) {
      fields[index] = newName;
      data.forEach((row) => {
        if (row.hasOwnProperty(currentName)) {
          row[newName] = row[currentName];
          delete row[currentName];
        }
      });
      return true;
    }
    return false;
  }

  // calc part

  minMaxRoundGrade(grade: any): number {
    return roundGrade(grade, this.API.options.options);
  }

  computeScaledGrade(points: number, maxPoints: number): number {
    return scaledGrade(points, maxPoints, this.API.options.options);
  }

  computedRoundedScaledGrade(points: number, maxPoints: number): number {
    return this.minMaxRoundGrade(this.computeScaledGrade(points, maxPoints));
  }

  calculateGrades() {
    if (this.API.isReadOnly) return;
    // ensure options exists
    if (isNaN(Number(this.API.options.options.node_grain))) {
      this.API.options.options.node_grain = '0.1';
      this.API.saveOptions();
    }
    if (isNaN(Number(this.API.options.options.note_min))) {
      this.API.options.options.note_min = '1.0';
      this.API.saveOptions();
    }
    if (isNaN(Number(this.API.options.options.note_max))) {
      this.API.options.options.note_max = '6.0';
      this.API.saveOptions();
    }
    if (!this.grade.students.fields.includes('Total')) {
      this.grade.students.fields.push('Total');
    }
    if (!this.grade.students.fields.includes('Grade')) {
      this.grade.students.fields.push('Grade');
    }
    if (!this.grade.students.fields.includes('FinalGrade')) {
      this.grade.students.fields.push('FinalGrade');
    }
    this.grade.students.data.forEach((row: { [key: string]: string | number }) => {
      const score = this.grade.scores[row.id];
      if (score) {
        // copy total to csv
        row.Total = score.total;
        // compute grade and store in csv
        row.Grade = parseFloat(
          this.computedRoundedScaledGrade(
            row.Total,
            parseFloat(this.API.options.options.points_max)
          ).toFixed(2)
        );
        // compute final grade and store in csv
        row.FinalGrade = parseFloat(
          this.minMaxRoundGrade(
            this.makeFunc(this.API.options.options.final_grade_formula)(row)
          ).toFixed(2)
        );
      } else {
        row.Total = '';
        row.Grade = '';
        row.FinalGrade = '';
      }
    });
    this.debounceSaveCSV();
  }

  saveCSV() {
    if (this.API.isReadOnly) return;
    this.API.$http({
      method: 'POST',
      url: this.API.URL + '/project/' + this.API.project + '/csv',
      headers: {
        'Content-Type': 'text/plain'
      },
      data: this.exportData()
    });
  }

  debounceSaveCSV = debounce(
    () => {
      if (!this.grade.isLoading && !this.API.isReadOnly) {
        this.saveCSV();
      }
    },
    2000,
    { maxWait: 10000 }
  );

  avg(rows: any[], getter: (o: any) => any): number {
    let total = 0;
    let count = 0;
    let nan = false;
    for (const row of rows) {
      const value = getter(row);
      if (value === '' || value === undefined || value === null) {
        continue;
      }
      count++;
      if (typeof value !== 'number') {
        nan = true;
      } else {
        total = total + value;
      }
    }
    if (count === 0) {
      return 0;
    }
    return nan ? count : total / count;
  }

  avgScore(getter: (o: any) => any) {
    const rows = Object.values(this.grade.scores).concat(Object.values(this.grade.unmatched));
    return this.avg(rows, getter);
  }

  avgStudentField(name: string): number {
    return this.avg(this.grade.students.data, (o) => o[name]);
  }

  avgScoreField(name: string): number {
    return this.avgScore((o) => o[name]);
  }

  avgQuestion(col: string): number {
    return this.avgScore((o) => o.questions[col]);
  }
}
