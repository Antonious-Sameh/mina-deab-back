// src/controllers/session.controller.js

const ClassSession = require('../models/ClassSession');
const Month         = require('../models/Month');
const Group          = require('../models/Group');
const User            = require('../models/User');
const Attendance      = require('../models/Attendance');
const Payment         = require('../models/Payment');
const { success, created, notFound, error } = require('../utils/apiResponse');
const { asyncHandler } = require('../middleware/error.middleware');
const { ARABIC_NAME_COLLATION } = require('../utils/nameSort');

const todayStr = () => new Date().toISOString().slice(0, 10);

// ── GET /api/sessions?month= ───────────────────────────────────────────────────
// Lists all sessions ("حصص") inside a month, in the order they were created.
const getSessions = asyncHandler(async (req, res) => {
  const { month: monthId } = req.query;
  if (!monthId) return error(res, 'معرف الشهر مطلوب', 400);

  const month = await Month.findById(monthId).lean();
  if (!month) return notFound(res, 'الشهر غير موجود');

  const sessions = await ClassSession.find({ month: monthId }).sort({ createdAt: 1 }).lean();

  return success(res, { sessions, month });
});

// ── POST /api/sessions ─────────────────────────────────────────────────────────
// Body: { monthId, name }
const createSession = asyncHandler(async (req, res) => {
  const { monthId, name } = req.body;

  const month = await Month.findById(monthId).lean();
  if (!month) return notFound(res, 'الشهر غير موجود');

  const session = await ClassSession.create({
    month: monthId,
    group: month.group,
    name,
    date:  todayStr(),
  });

  return created(res, { session }, 'تم إضافة الحصة بنجاح');
});

// ── PATCH /api/sessions/:id ────────────────────────────────────────────────────
// Body: { name }
const updateSession = asyncHandler(async (req, res) => {
  const session = await ClassSession.findById(req.params.id);
  if (!session) return notFound(res, 'الحصة غير موجودة');

  session.name = req.body.name;
  await session.save();

  return success(res, { session }, 'تم تعديل اسم الحصة بنجاح');
});

// ── DELETE /api/sessions/:id ───────────────────────────────────────────────────
// Deletes the session. Attendance records already taken for it stay in place
// (only unlinked) so the student's history and reports keep working.
const deleteSession = asyncHandler(async (req, res) => {
  const session = await ClassSession.findById(req.params.id);
  if (!session) return notFound(res, 'الحصة غير موجودة');

  await Attendance.updateMany({ session: session._id }, { $set: { session: null } });
  await session.deleteOne();

  return success(res, {}, 'تم حذف الحصة بنجاح');
});

// ── GET /api/sessions/:id/sheet ────────────────────────────────────────────────
// The combined table: الطالب | ID | حضور/غياب | دفع | باقي
// Merges the session's group students with:
//   - their Attendance record for this session's date
//   - their Payment record for this session's month (by month name)
const getSessionSheet = asyncHandler(async (req, res) => {
  const session = await ClassSession.findById(req.params.id).lean();
  if (!session) return notFound(res, 'الحصة غير موجودة');

  const [month, group] = await Promise.all([
    Month.findById(session.month).lean(),
    Group.findById(session.group).lean(),
  ]);

  // Online students never appear in the center sheet, even if one somehow
  // ended up assigned to a center group.
  const currentMembers = await User
    .find({
      group: session.group, role: 'student', isActive: true,
      $or: [{ studentType: 'center' }, { studentType: { $exists: false } }],
    })
    .select('_id name codePlain studentId')
    .sort({ name: 1 })
    .collation(ARABIC_NAME_COLLATION)
    .lean();

  // ── الحفاظ على تاريخ الحصص بعد نقل طالب لمجموعة تانية ────────────────────────
  // الطلاب فوق دول أعضاء المجموعة الحاليين بس. لو طالب كان فعلاً حاضر/غايب في
  // هذه الحصة بالذات وبعدين المدرس نقله لمجموعة تانية، سجل حضوره (Attendance)
  // فضل موجود في قاعدة البيانات زي ما هو تمامًا (مفيش أي حذف)، لكنه كان هيختفي
  // من كشف هذه الحصة القديمة تحديدًا لأنه بقى مش من أعضاء المجموعة الحاليين —
  // ده كان بيدي انطباع غلط إن تاريخه "ضاع". فبنضيفه هنا للكشف القديم بس (معلّم
  // بـ transferred:true)، من غير ما نأثر على أي حصة تانية (مفيش سجل حضور له
  // فيها أصلاً) ومن غير ما نغيّر عضويته الحالية في أي مجموعة.
  const currentMemberIds = new Set(currentMembers.map((s) => s._id.toString()));
  const sessionAttendance = await Attendance
    .find({ session: session._id })
    .select('student')
    .lean();
  const transferredOutIds = [...new Set(
    sessionAttendance
      .map((r) => r.student.toString())
      .filter((id) => !currentMemberIds.has(id))
  )];

  let students = currentMembers;
  if (transferredOutIds.length) {
    // مهم: هنا لازم نفرّق بين نوعين مختلفين من "مش موجود في أعضاء المجموعة
    // الحاليين" —
    //  1) الطالب اتنقل فعلاً لمجموعة تانية (حسابه لسه شغال isActive:true)
    //     → ده اللي المفروض يظهر بعلامة "منقول" عشان تاريخ الحصة يفضل واضح.
    //  2) الطالب حسابه اتعلّق (isActive:false) فقط، ولسه في نفس المجموعة
    //     → ده لازم يختفي بالكامل من الكشف، مش يتحط بعلامة "منقول" غلط.
    // فبنشترط isActive:true هنا عشان النوع التاني ميترجعش أصلاً.
    const transferredOutStudents = await User
      .find({ _id: { $in: transferredOutIds }, role: 'student', isActive: true })
      .select('_id name codePlain studentId')
      .lean();
    students = [
      ...currentMembers,
      ...transferredOutStudents.map((s) => ({ ...s, transferred: true })),
    ];
  }

  const studentIds = students.map((s) => s._id);

  const [attRecords, payRecords] = await Promise.all([
    Attendance.find({ student: { $in: studentIds }, session: session._id }).select('student status').lean(),
    Payment.find({ student: { $in: studentIds }, month: month?.name }).select('student requiredAmount paidAmount').lean(),
  ]);

  const attMap = {};
  attRecords.forEach((r) => { attMap[r.student.toString()] = r.status; });

  const payMap = {};
  payRecords.forEach((r) => { payMap[r.student.toString()] = r; });

  const sheet = students.map((s) => {
    const pay = payMap[s._id.toString()];
    const requiredAmount = pay ? pay.requiredAmount : (month?.price || 0);
    const paidAmount     = pay ? pay.paidAmount     : 0;
    return {
      student: s,
      status:  attMap[s._id.toString()] || null,
      payment: {
        paymentId:       pay ? pay._id : null,
        requiredAmount,
        paidAmount,
        remainingAmount: Math.max(0, requiredAmount - paidAmount),
        isPaid:          requiredAmount > 0 && paidAmount >= requiredAmount,
      },
    };
  });

  return success(res, { session, month, group, sheet });
});

// ── GET /api/sessions/:id/history ──────────────────────────────────────────────
// Read-only summary data for the attendance sheet: the PREVIOUS حصص of the
// SAME month (and therefore the same group) and each student's recorded status
// in them. "Previous" = created before this session (same order the sessions
// list uses: createdAt, then _id), so the current session is never included.
// Reuses the existing Attendance records — nothing new is stored. One query for
// the month's sessions + one for their attendance, regardless of group size.
// Response: { sessions: [{_id,name,date}] oldest→newest,
//             records:  { [studentId]: { [sessionId]: 'present'|'absent' } } }
const getSessionHistory = asyncHandler(async (req, res) => {
  const session = await ClassSession.findById(req.params.id).select('month group createdAt').lean();
  if (!session) return notFound(res, 'الحصة غير موجودة');

  const monthSessions = await ClassSession
    .find({ month: session.month })
    .sort({ createdAt: 1, _id: 1 })
    .select('_id name date')
    .lean();

  const currentIdx = monthSessions.findIndex((s) => s._id.equals(session._id));
  const previous = currentIdx === -1 ? [] : monthSessions.slice(0, currentIdx);

  if (!previous.length) return success(res, { sessions: [], records: {} });

  // group + date use the existing { group, date } index; session narrows it to
  // exactly these حصص (a different حصة on the same date is not included).
  const attendance = await Attendance
    .find({
      group:   session.group,
      date:    { $in: [...new Set(previous.map((s) => s.date))] },
      session: { $in: previous.map((s) => s._id) },
    })
    .select('student session status')
    .lean();

  const records = {};
  attendance.forEach((r) => {
    const sid = r.student.toString();
    (records[sid] = records[sid] || {})[r.session.toString()] = r.status;
  });

  return success(res, { sessions: previous, records });
});

// ── POST /api/sessions/:id/attendance ──────────────────────────────────────────
// Body: { records: [{ studentId, status }] }
// Upserts into the SAME Attendance collection used everywhere else in the
// app (student history, group stats, reports). Each حصة (ClassSession) gets
// its OWN independent record per student — matched by `session`, not by
// `date` — so two حصص that happen to fall on the same calendar date never
// share or overwrite each other's attendance. The date is still stored on
// the record so student history / group stats keep working exactly as before.
const submitAttendance = asyncHandler(async (req, res) => {
  const session = await ClassSession.findById(req.params.id);
  if (!session) return notFound(res, 'الحصة غير موجودة');

  const { records } = req.body;
  const teacherId = req.user.userId;

  const ops = records.map(({ studentId, status }) => ({
    updateOne: {
      filter: { student: studentId, session: session._id },
      update: {
        $set: {
          student:    studentId,
          group:      session.group,
          date:       session.date,
          status,
          session:    session._id,
          recordedBy: teacherId,
        },
      },
      upsert: true,
    },
  }));

  await Attendance.bulkWrite(ops, { ordered: false });

  return success(res, { submitted: records.length }, 'تم حفظ الحضور بنجاح');
});

module.exports = {
  getSessions,
  createSession,
  updateSession,
  deleteSession,
  getSessionSheet,
  getSessionHistory,
  submitAttendance,
};